# Slice 3 Design Spec: MCP 2.0 Stateless Core & Native Cloudflare Workers

- **Date:** 2026-12-06
- **Branch:** `feat/slice3-mcp2-native-workers` (based on `staging` @ `a935f95`)
- **Repo:** `Presscart/presscart-mcp`
- **Target Runtime:** Native Cloudflare Workers (`workerd`) + Node.js ≥ 22 (`@hono/node-server` for local dev & tests)
- **Target Protocol & SDK:** MCP `2026-07-28` (`@modelcontextprotocol/server@2.4.0`, `@modelcontextprotocol/core@2.4.0`, `zod@^4.2.0`, `hono@^4.13.x`) with `legacy: 'stateless'` dual-era support for `2025-11-25` clients.

---

## 1. Goal & Non-Goals

### Goals
1. **Eliminate the singleton Cloudflare Container bottleneck & 60s cold starts:** Migrate `presscart-mcp` from Express 5 + stateful `StreamableHTTPServerTransport` + singleton `McpContainer` Durable Object (`INSTANCE_NAME = 'main'`, 30-min keep-alive cron) to a **stateless native Cloudflare Worker** serving MCP `2026-07-28` and `2025-11-25` (`legacy: 'stateless'`) globally at the edge.
2. **Adopt MCP 2.0 (`2026-07-28`) capabilities safely with zero regressions for 2025-era clients:**
   - Dual-era `createMcpHandler` (`server/discover`, `Mcp-Method`/`Mcp-Name`, `cacheHints` with private per-user scoping on `/mcp`).
   - Role-filtered `tools/list` using Slice 2's authoritative `has_publisher_team` OAuth JWT claim (86 → 63 tools for buyer-only users).
   - **Skills over MCP** (`@modelcontextprotocol/server/ext/skills`, SEP-2640) served in-memory (`memorySkillFiles`) on `/mcp` with persona-aware visibility.
   - **Capability-gated MRTR Form Elicitation** (`inputRequired` + HMAC-signed `createRequestStateCodec`) on high-stakes mutations (`create_order`, `submit_article` for `pending-publishing`, `replace_article_file`).
   - **Structured `outputSchema`** on all 86 canonical tools (using safe `z.looseObject(...)` envelopes so backend field additions never break runtime output validation).
   - **Discovery & OAuth 2.1 hardening:** `/.well-known/mcp/server-card.json` alias alongside `/mcp/server-card`, OAuth CORS (`/.well-known/*`, `/oauth/register`, `/oauth/token`), Workers Rate Limiting bindings for OAuth endpoints, and route-scoped body limits with zero middleware shadowing.
3. **Preserve 100% of locked security, directory, and analytics invariants** while making PostHog MCP Analytics flush cleanly per request via `ctx.waitUntil(...)` with `nodejs_als` enabled.

### Explicit Non-Goals (Deferred / Out of Scope for Slice 3)
- **MCP Tasks (SEP-2663):** Verified against `@modelcontextprotocol/server@2.4.0` (`dist/src-DdvbAHrR.mjs:293,1799`) that the 2025-11-25 `tasks/*` wire schemas are marked `@deprecated` with no SDK runtime, and `tasks/get` is rejected on `2026-07-28` (`MethodNotSupportedByProtocolVersion`). Revisit once `@modelcontextprotocol/ext-tasks` ships in SDK v2.x.
- **CIMD (`client_id_metadata_document_supported`) and RFC 9207 `iss` (`authorization_response_iss_parameter_supported`):** Upstream Supabase Auth's OAuth 2.1 server requires DCR UUID `client_id`s and handles the `/oauth/authorize` redirect back to `redirect_uri` directly (where it either omits `iss` or emits its own Supabase issuer, not the facade issuer `https://mcp.presscart.com`). Advertising either flag without upstream Supabase support would break compliant OAuth clients. Both remain omitted until upstream Supabase Auth supports them.
- **>70 KB direct file uploads / presigned S3 PUT & MCP Apps (SEP-1865):** Explicitly Slice 4 (requires new `presscart-app` presigned-PUT + confirm endpoints). The 100 KB `/mcp*` JSON body cap and dashboard upload hint remain intact.
- **Staff MCP / Publisher in-app article review & publishing:** Permanently out of scope per locked product invariants.

---

## 2. Locked Invariants (Must Not Regress)

1. **Directory profiles (`/mcp/openai`, `/mcp/claude-directory`):**
   - Strictly locked at **10 read-only tools**, exact case-sensitive non-trailing-slash path matching, strict `outputSchema` (`z.strictObject`), zero analytics param injection (`context: false`, `captureModel: false`, `enableConversationId: false`), `$mcp_response` & `$mcp_error_message` stripped in PostHog `beforeSend`, no Skills extension attached, and isolated per-route OAuth audiences (`https://mcp.presscart.com/mcp/<profile>`).
2. **Publisher article review/approve/publish stays strictly in-app:** Never expose Google Doc links (`docs.google.com`) to publishers; `omitInternalArticleUrls()` and `audience` handling stay intact.
3. **Active-only tags & disclaimers:** `list_tags` and `list_disclaimers` remain strictly active-only with strict input schemas rejecting `include_archived`.
4. **Informational-only `update_outlet_niche`:** Sends only `{ acceptance, notes }`; never exposes `offered`.
5. **PostHog MCP Analytics redaction:** `content_base64`, `google_doc_url` variants, compliance responses/intents, notes, and `sanitizeSensitiveFields` / `sanitizeSensitiveText` protections remain 100% enforced.
6. **Zero hardcoded secrets or machine-local paths:** Secrets (`MCP_INTERNAL_AUTH_TOKEN`, `POSTHOG_KEY`, optional `MCP_REQUEST_STATE_SECRET`) remain Worker secrets / runtime env vars only.

---

## 3. Architecture Overview

### 3.1 Dependency & Validation Upgrade
| Package | Current | Slice 3 Target | Notes |
|---|---|---|---|
| MCP SDK | `@modelcontextprotocol/sdk@^1.32.2` | `@modelcontextprotocol/server@^2.4.0` + `@modelcontextprotocol/core@^2.4.0` | Native `workerd` shim (`./_shims` auto-selects `CfWorkerJsonSchemaValidator`), `createMcpHandler`, `SkillsExtension`, `inputRequired`, `createRequestStateCodec`, `verifyBearerToken` |
| HTTP Framework | `express@^5.2.1`, `@types/express` | `hono@^4.13.x` + `@hono/node-server@^1.19.x` | Web-Standard `Request`/`Response` native on Workers; `@hono/node-server` serves local `npm run dev` / `npm start` and Node integration tests |
| Validation | `zod@^3.25.76` | `zod@^4.2.0` | Required peer/direct dep of `@modelcontextprotocol/server@2.4.0` |
| Analytics | `@posthog/mcp@^1.13.0`, `posthog-node@^6.6.0` | Unchanged (already verified v2 + Zod v4 + `workerd` compatible) | Uses `flushAt: 1, flushInterval: 0` on Workers + `ctx.waitUntil(analytics.flush())` |
| Auth / JWT | `jose@^6.2.1` | Unchanged (pure Web Crypto + `fetch`) | Shared `createRemoteJWKSet` per isolate |

#### Zod v3 → v4 Migration Plan (Verified Sites)
1. `src/oauth-protocol.ts:40`: `z.record(z.unknown())` → `z.record(z.string(), z.unknown())`.
2. `src/oauth-protocol.ts:79,89`: `z.ZodIssueCode.custom` → `'custom'`.
3. `src/directory/output-schemas.ts:7`: `z.ZodObject<z.ZodRawShape, 'strict'>` → `z.ZodObject<z.ZodRawShape, z.core.$strict>`.
4. `src/directory/results.test.ts:456` & `src/directory/tools/index.test.ts:630`: Replace internal `schema._def.unknownKeys === 'strict'` check with Zod v4 strictness assertion (e.g., `schema.safeParse({ ...valid, __unexpected: true }).success === false` or `schema.def.catchall instanceof z.ZodNever`).
5. **UUID compatibility:** In Zod v4, `z.string().uuid()` strictly enforces RFC 4122 version/variant bits (`[1-8]` / `[89ab]`), whereas Zod v3 accepted any 8-4-4-4-12 hex UUID (`z.guid()` in v4). To prevent rejecting legitimate legacy/seeded non-RFC4122 UUIDs in tests or Presscart fixtures while preserving exact 8-4-4-4-12 UUID format validation, define a shared `uuidSchema` helper (`z.guid()` or verify whether Presscart DB/tests use non-RFC4122 IDs — specifically check `src/tools/*.test.ts` and `src/directory/**/*.test.ts` before picking `z.uuid()` vs `z.guid()`!).
   - *Decision:* Use `z.guid()` via shared `uuidSchema` for inbound/outbound Presscart UUIDs (matches Zod v3's exact 8-4-4-4-12 hex contract with zero risk of breaking non-v4 UUIDs or existing test fixtures), and keep `.trim().pipe(z.email())` / `.trim().pipe(z.url())` where `.trim()` precedes format validation (`src/tools/outlets.ts:340`, `src/tools/articles.ts:44`).
6. Modernize `.strict()` → `z.strictObject(...)` (or `.strict()`, still supported in Zod v4 classic) and `.passthrough()` → `.loose()` / `z.looseObject(...)`.
7. Update `src/tools/publisher-tools.test.ts:151` if Zod v4's enum error text differs from Zod v3's received-value echo (asserting `Input validation error` + field/enum mention without brittle Zod v3 message coupling).
8. Migrate `server.registerTool` calls cleanly to `z.object(...)` `inputSchema` (or verify raw-shape vs `z.object(...)` compatibility with `@posthog/mcp` and `tool-test.fixtures.ts`).

---

### 3.2 Pure Web-Standard Runtime & Per-Request Environment Injection

Remove all Node-only runtime dependencies from `src/` (except `src/http.ts`, which remains the Node HTTP launcher):

| File | Current Node Dependency | Web-Standard Replacement |
|---|---|---|
| `src/env.ts` | Module-load `envSchema.parse(process.env)` | Export pure `parseEnv(source: Record<string, unknown>): AppEnv` + `AppEnv` type + `resolvePostHogProjectToken`. Export lazy `getProcessEnv()` (Node-only fallback for `src/http.ts` and backwards-compatible unit tests; **never** called at module import time in Workers!) |
| `src/utils/tool-context.ts` | Imports module-level `env` (`PRESSCART_API_URL`, `PRESSCART_API_TIMEOUT_MS`, `MCP_INTERNAL_AUTH_TOKEN`) and reads `extra.authInfo` | Extend `ServerOptions` with `runtimeEnv: RuntimeApiConfig` (`presscartApiUrl`, `presscartAppUrl`, `presscartApiTimeoutMs`, `mcpInternalAuthToken`), defaulting lazily to `getProcessEnv()` only when omitted in legacy unit tests. Read `extra?.http?.authInfo ?? extra?.authInfo` (supports both MCP SDK v2 `ServerContext` and existing test harnesses!). |
| `src/utils/article-urls.ts` | Imports module-level `env` (`PRESSCART_APP_URL`, `PRESSCART_API_URL`) | Accept optional `{ presscartAppUrl?, presscartApiUrl }` config (threaded from `ServerOptions.runtimeEnv`, falling back to `getProcessEnv()` only when omitted in unit tests). |
| `src/utils/network.ts` | `import { isIP } from 'node:net'` | Pure-JS RFC-compliant `isIpv4(value)` & `isIpv6(value)` helpers (zero `node:net`). |
| `src/utils/base64.ts` *(new)* | `node:buffer` / implicit global `Buffer` in `src/utils/file-upload.ts`, `src/oauth-router.ts`, `src/oauth-protocol.ts` | Pure-JS `decodeStrictBase64(value): Uint8Array`, `encodeBase64(bytes): string`, `utf8ByteLength(value): number` (`new TextEncoder().encode(value).byteLength`), and `concatBytes(chunks, totalLength): Uint8Array`. |
| `src/utils/crypto.ts` *(new)* | `node:crypto` (`createHash`, `randomUUID`, `timingSafeEqual`) in `src/http-app.ts` & `src/server-card.ts` | Web Crypto `sha256Base64Url(input)`, `sha256Hex(input)`, `constantTimeEqual(a, b)` (SHA-256 digest + fixed-length XOR accumulator — works identically in `workerd` and Node.js without `node:crypto`!). |
| `src/analytics.ts` | `timer.unref()` at L711; `extra.authInfo` at L731; `WeakRef`/`FinalizationRegistry` shutdown tracking | Guard `.unref?.()` (safe in both Node and Workers); read `extra?.http?.authInfo ?? extra?.authInfo`; accept `edgeMode?: boolean` (`flushAt: 1, flushInterval: 0` on Workers so zero background intervals leak across Worker requests) and return per-server/client `flush()` cleanly awaited via `ctx.waitUntil(...)`. |

---

### 3.3 Stateless Dual-Era HTTP Layer (Hono + `createMcpHandler`)

Replace `src/http-app.ts`, `src/http-route-errors.ts`, `src/oauth-http.ts`, `src/oauth-router.ts`, and `src/server-card.ts` with Web-Standard Hono handlers so the exact same `HttpApp` (`app.fetch(request, env, ctx)`) runs natively on Cloudflare Workers AND on Node.js via `@hono/node-server`.

#### Route Table & Exact Middleware Order (Preserving Every Security Boundary)

1. **Global Host Header Validation** (`src/http-app.ts`):
   - Runs on ALL routes before any route handler.
   - Reuses our strict `parseHostHeader` / `allowedHosts` logic (port-agnostic hostname allowlist; rejects missing, malformed, or disallowed `Host` with `403` JSON-RPC `-32000`).
2. **OAuth Discovery & Translator Routes** (`src/oauth-router.ts`, mounted when `oauth` enabled):
   - **Open CORS on all `/.well-known/*` discovery endpoints** (`GET`, `HEAD`, `OPTIONS`):
     - `Access-Control-Allow-Origin: *`
     - `Access-Control-Allow-Methods: GET, HEAD, OPTIONS`
     - `Access-Control-Allow-Headers: content-type, accept`
     - `Cache-Control: public, max-age=300`
   - **Browser CORS on `/oauth/register` and `/oauth/token`** (`POST`, `OPTIONS`):
     - `Access-Control-Allow-Origin: *` (per MCP OAuth 2.1 browser client spec — neither endpoint uses ambient cookies; `/oauth/token` authenticates via client credentials / PKCE `code_verifier` and `/oauth/register` is public DCR).
     - `Access-Control-Allow-Methods: POST, OPTIONS`
     - `Access-Control-Allow-Headers: authorization, content-type`
     - `OPTIONS` returns `204` with `Access-Control-Max-Age: 86400`.
     - `/oauth/authorize` stays a top-level browser `GET` redirect (no XHR CORS).
   - **Path-matching parity preserved:**
     - Canonical metadata paths (`/.well-known/oauth-protected-resource`, `/.well-known/oauth-protected-resource/mcp`, `/.well-known/oauth-authorization-server`, `/.well-known/oauth-authorization-server/mcp`, `/.well-known/openid-configuration`, `/.well-known/openid-configuration/mcp`): case-insensitive + optional single trailing slash (matching existing Express behavior for legacy clients).
     - Directory metadata paths (`/.well-known/{oauth-protected-resource,oauth-authorization-server,openid-configuration}/mcp/<profile>`): **exact case-sensitive, no-trailing-slash match** (any case or slash variant returns `404`).
   - **Route-scoped strict body parsing & limits (zero shadowing):**
     - All OAuth routes enforce 8 KB request URL cap → `414`.
     - `enforceSecureTransport`: accepts `https:` (from `new URL(request.url).protocol`) OR verified loopback (`localhost`, `127.0.0.1`, `[::1]`, or trusted proxy `x-forwarded-proto: https` ONLY when explicitly configured in Node proxy mode — **never** trust raw `x-forwarded-proto` on Cloudflare Workers!).
     - `/oauth/register`: strict `application/json` (content-type check + 32 KB streaming byte cap before `JSON.parse`) → `400`/`413` OAuth JSON `{ error: 'invalid_request', error_description: 'request body is invalid' }`.
     - `/oauth/token`: strict `application/x-www-form-urlencoded` (16 KB streaming byte cap before `URLSearchParams`) → same RFC 6749 error format.
     - Upstream Supabase responses remain capped at 64 KB (`readLimitedJson` using `concatBytes`).
   - **Injectable `OAuthRateLimiter`:**
     - Interface: `limit(endpoint: 'authorize' | 'register' | 'token', key: string): Promise<{ success: boolean; retryAfterSeconds?: number }>`.
     - Client IP extraction: injected `resolveClientIp(c)` — on Cloudflare Workers reads `CF-Connecting-IP` (never client-spoofable `X-Forwarded-For`); on Node reads socket remote address (or single trusted proxy hop if configured).
     - On Cloudflare Workers: backed by Workers `ratelimits` bindings (`OAUTH_AUTHORIZE_LIMITER` 60/60s, `OAUTH_REGISTER_LIMITER` 20/60s, `OAUTH_TOKEN_LIMITER` 120/60s).
     - Fallback (Node / local dev / tests without bindings): bounded in-memory sliding/fixed-window Map (existing 10k-entry cap).
3. **MCP Server Card Discovery (SEP-2127)** (`src/server-card.ts`):
   - Mounted **before** `/mcp` Origin/CORS middleware so public cross-origin browser discovery always succeeds.
   - Served at **BOTH**:
     - `/mcp/server-card` (existing canonical path)
     - `/.well-known/mcp/server-card.json` (MCP 2.0 well-known alias!)
   - Methods: `GET`, `HEAD`, `OPTIONS`.
   - `supportedProtocolVersions`: `[...SUPPORTED_PROTOCOL_VERSIONS]` from `@modelcontextprotocol/server@2.4.0` (now advertises `2026-07-28` alongside `2025-11-25`!).
   - Headers: `Access-Control-Allow-Origin: *`, `Cache-Control: public, max-age=3600`, strong SHA-256 `ETag` (computed via Web Crypto lazily once per card URL, cached in memory), weak-ETag-aware `If-None-Match` → `304`, `Content-Type: application/mcp-server-card+json`.
4. **Health & OpenAI Domain Challenge:**
   - `GET /health` → `200 { ok: true }` (still subject to Host validation).
   - `GET`/`HEAD /.well-known/openai-apps-challenge` (when `OPENAI_APPS_CHALLENGE_TOKEN` is set): exact case-sensitive, no-trailing-slash match; `text/plain`, `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`; other methods → `405` with `Allow: GET, HEAD`.
5. **MCP Endpoints (`/mcp`, `/mcp/openai`, `/mcp/claude-directory`):**
   - **CORS & Origin validation:**
     - Exact `Origin` reflection only when `Origin` is in `allowedOriginSet`; disallowed `Origin` → `403` JSON-RPC `-32000 Invalid Origin header`.
     - Exposed headers: `mcp-protocol-version, mcp-session-id, www-authenticate`.
     - Preflight `OPTIONS` allowed headers include MCP 2.0 headers (`mcp-method`, `mcp-name`, `mcp-protocol-version`, `mcp-session-id`, `last-event-id`, `accept`, `authorization`, `content-type`, plus `x-presscart-api-token` only when OAuth is disabled).
   - **Path matching split preserved:**
     - Canonical `/mcp`: case-insensitive + optional single trailing slash (e.g., `/MCP`, `/mcp/`).
     - Directory `/mcp/openai`, `/mcp/claude-directory`: exact case-sensitive, no-trailing-slash match.
   - **Method handling (Stateless MCP 2.0 + Legacy Stateless):**
     - `POST`: authenticates request, validates JSON body (100 KB byte cap → `413` JSON-RPC `-32000` with Presscart dashboard upload guidance; invalid JSON → `400` JSON-RPC `-32700`), passes `{ authInfo, parsedBody }` to `createMcpHandler(...).fetch(request, { authInfo, parsedBody })`!
     - `GET` / `DELETE` / other methods on matched MCP paths:
       - Wait — **check auth order on `GET`/`DELETE`!** In MCP OAuth mode, run bearer auth (or return `405` with `Allow: POST, OPTIONS`?): running bearer auth FIRST on `GET`/`DELETE` (before `405`) matches existing behavior where unauthenticated `GET /mcp` receives `401 WWW-Authenticate: Bearer resource_metadata=...` so clients that probe via GET still discover OAuth! Once authenticated (or when OAuth is off), `createMcpHandler` (`legacy: 'stateless'`) answers `GET` and `DELETE` with `405` (`Method not allowed.`)!
       - Any other HTTP method (`PUT`, `PATCH`, etc.) on known MCP paths returns `405` JSON-RPC `-32000 Method not allowed`.
   - **Authentication (Web-Standard `requireBearerAuth` / `verifyBearerToken`):**
     - **OAuth mode (`MCP_OAUTH_ENABLED=true`):**
       - Reject `X-Presscart-API-Token` with `400`.
       - Call `@modelcontextprotocol/server`'s `verifyBearerToken(authHeader, { verifier, expectedResource, requiredScopes: [], resourceMetadataUrl })` (with per-endpoint `SupabaseOAuthVerifier` sharing one `jose` JWKS set per isolate!).
       - Note: `SupabaseOAuthVerifier` throws `OAuthError(OAuthErrorCode.InvalidToken, ...)` (from `@modelcontextprotocol/server`) instead of v1's `InvalidTokenError`, and `bearerAuthChallengeResponse(error, { resourceMetadataUrl })` produces the exact RFC 9728 `401` + `WWW-Authenticate` response!
       - **Important legacy audience caveat:** When `MCP_OAUTH_LEGACY_AUDIENCE` is configured on canonical `/mcp`, `SupabaseOAuthVerifier` ALREADY verifies `aud` against `audiences` (`[resource, legacyAudience]`) and stamps `authInfo.resource = this.options.resource` (canonical resource), so passing `expectedResource: resource` in `verifyBearerToken` accepts both canonical and legacy-audience tokens while directory verifiers accept ONLY their exact directory resource!
     - **Direct API-token mode (`MCP_OAUTH_ENABLED=false`):**
       - Reject `Authorization` header with `400`.
       - Require/verify `X-Presscart-API-Token` via `GET /auth/token` (cached 60s in isolate-local bounded SHA-256 cache; note: in stateless mode, every request carrying `X-Presscart-API-Token` attaches `authInfo` directly — no stateful session table!).
       - Unauthenticated discovery (`initialize` / `server/discover` / `tools/list` without `X-Presscart-API-Token` when OAuth is disabled) continues to work identically to today (tool calls fail cleanly at `createPresscartApiClient` if no credential was provided).
   - **Stateless PostHog session correlation (`withMcpSessionHeader`):**
     - On canonical `/mcp` ONLY (when `analytics` is enabled): wrap the `createMcpHandler.fetch` leg with `@posthog/mcp`'s `withMcpSessionHeader` ONLY if we verify it doesn't break any MCP 2025/2026 client tests!
     - *Check:* `withMcpSessionHeader` inspects `POST` `initialize` (2025-era only; no-op on `2026-07-28` modern requests!) and stamps `Mcp-Session-Id: <encoded-token>` so PostHog correlates legacy 2025 multi-turn calls without server-side session storage; `legacyStatelessFallback`'s `WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined })` ignores inbound `Mcp-Session-Id` (`validateSession` returns immediately when `sessionIdGenerator === undefined`).
     - On directory routes (`/mcp/openai`, `/mcp/claude-directory`): do **NOT** inject extra session headers or analytics parameters — preserve minimal directory response shape!

---

### 3.4 Role-Filtered `tools/list` (`has_publisher_team`)

Using `authInfo?.extra?.has_publisher_team` (already extracted in `src/supabase-oauth.ts:137` from `presscart-app` PR #1237):

- **Catalog Variant Resolution (`resolveToolCatalogMode(authInfo)`):**
  - If `authInfo?.extra?.has_publisher_team === false` → `'client'` (omits the 23 strictly publisher-only tools → **63 tools**).
  - Otherwise (`true` or `undefined` — publisher teams, dual-role teams, pre-Slice-2 tokens, direct API tokens, or unauthenticated `server/discover` probes) → `'all'` (**all 86 tools**).
- **Explicit 23 Strictly Publisher-Only Tools (Hidden when `mode === 'client'`):**
  - `outlets.ts` (11): `list_outlets`, `get_outlet`, `create_outlet`, `update_outlet`, `update_outlet_niche`, `get_outlet_statistics`, `start_outlet_domain_verification`, `verify_outlet_domain`, `get_outlet_authorization`, `submit_outlet_authorization`, `get_publisher_scoreboard`
  - `outlet-channels.ts` (4): `list_outlet_channels`, `create_outlet_channel`, `update_outlet_channel`, `delete_outlet_channel`
  - `products.ts` (5): `list_products`, `get_product`, `create_product`, `update_product`, `set_product_active`
  - `orders.ts` (1): `list_order_items`
  - `articles.ts` (1): `list_publisher_articles`
  - `agreements.ts` (1): `get_publisher_agreement_status`
- **Explicitly Kept in `'client'` Mode (4 nuanced shared tools):**
  - `list_tags` (buyer `list_product_listings.filters.tags`)
  - `list_disclaimers` (buyer `list_product_listings.filters.disclaimer`)
  - `list_product_types` (buyer `list_profile_order_items.type`)
  - `get_publisher_onboarding_status` (explicitly reports `not_applied` / `pending` for `is_publisher = false` teams!)
- **Server `tools/list` Caching & `cacheHints`:**
  - `McpServer` sets `cacheHints`:
    - Canonical `/mcp`: `{ 'server/discover': { ttlMs: 300_000, cacheScope: 'public' }, 'tools/list': { ttlMs: 60_000, cacheScope: 'private' } }` (`private` because `tools/list` varies by `has_publisher_team`!).
    - Directory `/mcp/openai` & `/mcp/claude-directory`: `{ 'server/discover': { ttlMs: 300_000, cacheScope: 'public' }, 'tools/list': { ttlMs: 300_000, cacheScope: 'public' } }`.
  - Module-level `staticToolsListCache` caches compiled JSON Schema `tools/list` output keyed by `legacy:all`, `legacy:client`, `openai:...`, `claude-directory:...`, registered via `server.server.setRequestHandler('tools/list', ...)` BEFORE `instrumentPresscartMcpServer` so:
    1. `Server._wrapHandler` still attaches MCP 2.0 `cacheHints` automatically on every call!
    2. `@posthog/mcp` still observes every `tools/list` call!
    3. Per-request `McpServer` construction never re-runs Zod-to-JSON-Schema conversion across 86 tools!

---

### 3.5 Skills Over MCP (SEP-2640, `@modelcontextprotocol/server/ext/skills`)

Serve in-memory workflow playbooks via `SkillsExtension.load(memorySkillFiles(...), { prefix: 'presscart', cacheHint: { ttlMs: 300_000, cacheScope: 'private' }, strict: true })` on canonical `/mcp` ONLY (never on directory profiles).

- **Two pre-loaded isolate-cached `SkillCatalog` instances** (built lazily once per isolate and reused across every request's `McpServer` via `catalog.attach(server)`):
  1. **`client` catalog** (4 skills, attached when `mode === 'client'`):
     - `skill://presscart/discover-and-order-placements/SKILL.md` — Marketplace search (`list_product_listings`, `list_tags`, `list_disclaimers`, `get_product_listing`), credit & funding checks (`get_team_credits`, `get_team_funding`), safe `create_order` confirmation & `idempotency_key`, unpaid `checkout_link`, and `get_order_approval` / `list_pending_swaps`.
     - `skill://presscart/manage-campaigns-and-articles/SKILL.md` — Organizing paid order items into campaigns (`list_profile_order_items`, `add_order_items_to_campaign`, `assign`/`move`), uploading/replacing articles, compliance checks (`start_article_compliance_check`, `get_article_compliance_check`, `request_compliance_check_review`), and `submit_article`.
     - `skill://presscart/check-order-status/SKILL.md` — Canonical full-access order lookup, statuses, line items, and swaps.
     - `skill://presscart/report-campaign-progress/SKILL.md` — Canonical full-access campaign progress, status counts, live URLs, and paid placement transparency rules.
  2. **`all` catalog** (6 skills = 4 client + 2 publisher, attached when `mode === 'all'`):
     - `skill://presscart/manage-publisher-catalog/SKILL.md` — Publisher onboarding (`get_publisher_onboarding_status`, `get_publisher_agreement_status` in-app signing rule), active-only `list_tags`/`list_disclaimers`, outlets (`create_outlet`, `update_outlet`, domain verification, authorization), channels (`OTHER`/`LISTICLE`), products (`create_product`, safe `PATCH` `update_product`), and informational-only `update_outlet_niche`.
     - `skill://presscart/track-publisher-fulfillment-and-earnings/SKILL.md` — `list_order_items`, `list_publisher_articles` (strict in-app review/approve/publish boundary — no Google Docs), `get_publisher_scoreboard` (cents/bps unit conversion), and `list_comments`/`create_comment`.
- **Canonical `/mcp` Server `instructions`:** Add concise server instructions on `/mcp` explaining role-scoped tool visibility, the `presscart` Skills catalog, in-app publisher editorial boundaries, and Team Credit / order confirmation rules.

---

### 3.6 Capability-Gated MRTR Form Elicitation (`inputRequired` + `createRequestStateCodec`)

Protect the 3 highest-stakes irreversible/financial mutations on canonical `/mcp` when the client supports MCP `2026-07-28` form elicitation:

1. **Tools covered:**
   - `create_order` — summarizes `team_slug`, `profile_id`, item count / `product_id`s / quantities, `apply_credits` (explicitly warning if Team Credits may auto-pay immediately vs Stripe checkout), and asks for `{ confirm: true }`.
   - `submit_article` (ONLY when `status === 'pending-publishing'`) — summarizes `team_slug` and `article_id`, warns that approving for publishing hands off to publisher fulfillment, and asks for `{ confirm: true }`. (`draft-ready-for-review` runs without confirmation.)
   - `replace_article_file` — summarizes `team_slug`, `article_id`, and replacement file/Google Doc source, warns it overwrites the submitted article, and asks for `{ confirm: true }`.
2. **Strict Capability & Secret Gate (Zero Regression on Legacy Clients):**
   - Elicitation runs **ONLY** when ALL three hold:
     1. `ctx.era === 'modern'` (`2026-07-28`)
     2. Client declared form elicitation capability: `isRecord(caps?.elicitation) && (caps.elicitation.form !== undefined || Object.keys(caps.elicitation).length === 0)` (matching `@modelcontextprotocol/server@2.4.0`'s exact `missingClientCapabilities` rule!).
     3. Request-state HMAC key is available (derived via domain-separated `SHA-256("presscart-mcp:mrtr-request-state:v1:" + secret)` from `MCP_REQUEST_STATE_SECRET ?? MCP_INTERNAL_AUTH_TOKEN`, yielding a 32-byte `Uint8Array` shared identically across all Worker isolates!).
   - When any condition does not hold (all 2025-era `legacy` clients, modern clients without `elicitation.form`, or local unconfigured dev without a secret): tool executes directly with zero behavioral regression!
3. **Anti-Tampering `requestState` Binding:**
   - Use `createRequestStateCodec<PendingConfirmationState>({ key, ttlSeconds: 600, bind })` with:
     - `bind(ctx)`: binds principal (`sub` or `team_id` from `ctx.http?.authInfo`) + `ctx.mcpReq.method`.
     - Payload `{ tool: string, argsHash: string }` where `argsHash` is the SHA-256 of canonical deterministic JSON of the validated tool arguments!
   - On retry round:
     - SDK verifies `requestState` HMAC + expiry + principal binding BEFORE entering the handler (invalid/tampered/expired state fails closed with `-32602 Invalid or expired requestState`).
     - Handler checks `inputResponse(ctx.mcpReq.inputResponses, 'confirm')`:
       - `decline` or `cancel` → return non-error JSON `{ cancelled: true, message: '...' }` without calling Presscart API.
       - `accept` with `acceptedContent(..., 'confirm', z.object({ confirm: z.boolean() }))?.confirm === true` AND `verifiedState?.tool === toolName && verifiedState.argsHash === currentArgsHash` → execute the mutation!
       - Argument mismatch (LLM altered `product_id`, `quantity`, or `apply_credits` after user confirmed!) → re-issue fresh elicitation for the new arguments (never execute unconfirmed arguments!).

---

### 3.7 Full `outputSchema` Coverage Across All 86 Canonical Tools

- Add `src/tools/output-schemas.ts` defining reusable **Zod v4 `z.looseObject(...)`** output schemas matching Presscart API's real response envelopes (keeping `get_user` and `add_order_items_to_campaign`'s detailed schemas and adding domain-accurate loose schemas for the remaining 84 tools).
- **Key safety rules:**
  1. Every schema is a `z.looseObject(...)` (equivalent to Zod v3 `.passthrough()`, matching `.codex/rules/stack.md:47`) so additive backend fields never break `McpServer.validateToolOutput()`.
  2. Array-returning tools (`jsonResult(array)` wraps arrays as `{ records: [...] }` in `structuredContent`) use `recordsOutputSchema = z.looseObject({ records: z.array(z.unknown()) })` (or typed loose item schemas).
  3. Nullable/optional fields from Presscart API use `.nullish()` so `null` or omitted fields never cause false validation failures in production.
  4. Registering `outputSchema` on all 86 canonical tools is enforced by a unit test asserting `100%` `outputSchema` coverage (86/86 canonical + 10/10 directory) AND testing real `McpServer` round-trip `validateToolOutput()` against every tool's test fixtures!

---

### 3.8 Native Cloudflare Worker Entrypoint & Deployment Cutover

#### `cloudflare/worker.ts` & `cloudflare/env.d.ts`
- Delete singleton container files (`cloudflare/readiness.ts`, `cloudflare/readiness.test.ts`, `cloudflare/forwarding.ts`, `cloudflare/forwarding.test.ts`).
- `cloudflare/worker.ts` exports a stateless `ExportedHandler<Env>`:
  - Parses `env` via `parseEnv(environment)` and caches the built `{ httpApp, analytics, fingerprint }` per isolate (rebuilding only if env var values change, so JWKS, verified JWT cache, `SkillsExtension` catalogs, and compiled `tools/list` cache persist across warm isolate requests!).
  - Wires Workers `ratelimits` bindings (`OAUTH_AUTHORIZE_LIMITER`, `OAUTH_REGISTER_LIMITER`, `OAUTH_TOKEN_LIMITER`) into `createHttpApp(...)` using `CF-Connecting-IP`.
  - Runs `const response = await runtime.httpApp.app.fetch(request, environment, context)`.
  - Calls `if (runtime.analytics) context.waitUntil(runtime.analytics.flush().catch(...))` on MCP routes so PostHog events reliably deliver before isolate freeze without adding latency to the HTTP response!
- Add `cloudflare/worker.test.ts` testing:
  - Worker `fetch` across `/health`, `/mcp/server-card`, `/.well-known/mcp/server-card.json`, OAuth discovery + CORS, Workers rate-limit binding enforcement (`429`), MCP `2026-07-28` `server/discover` & `tools/list` (both `has_publisher_team: true` and `false`), MCP `2025-11-25` legacy stateless `initialize` → `tools/list`, Skills over MCP, MRTR elicitation, and `ctx.waitUntil` PostHog flush!

#### `wrangler.jsonc` Changes
- Add `"compatibility_flags": ["nodejs_als"]` (enables `AsyncLocalStorage` for `@posthog/mcp` request scoping on Workers).
- Remove:
  - `"triggers": { "crons": ["*/30 * * * *"] }` (no container to keep warm!)
  - `"durable_objects"` (`MCP_CONTAINER`)
  - `"exports"` (`McpContainer`)
  - `"containers"` (`presscart-mcp-mcpcontainer`)
- Add `"ratelimits"` bindings (`OAUTH_AUTHORIZE_LIMITER`, `OAUTH_REGISTER_LIMITER`, `OAUTH_TOKEN_LIMITER` with 60s period matching `60/20/120` limits).
- Keep `vars`, `observability`, `upload_source_maps`, and existing Worker secrets (`MCP_INTERNAL_AUTH_TOKEN`, `POSTHOG_KEY`).
- **Keep `src/http.ts` (`@hono/node-server`) and `Dockerfile` working** for local Node dev (`npm run dev`, `npm start`) and container fallback if needed — `wrangler.jsonc` simply no longer references `./Dockerfile`.

#### Cloudflare Production Cutover & Rollback Runbook (Documented in README & PR)
1. **Dry-run bundle verification:** `npx -y wrangler@4.163.0 deploy --dry-run --outdir /tmp/presscart-mcp-dry` (must succeed cleanly with zero container build and zero Node built-in bundling errors!).
2. **Deploy native Worker:** `npx -y wrangler@4.163.0 deploy --message "vX.Y.Z (<sha>) native workers mcp-2.0"` — Cloudflare reconciles the declarative `exports` block automatically when `McpContainer`, `durable_objects`, and `containers` are removed together.
3. **Clean up orphaned Container application (stops Container billing):**
   - `npx -y wrangler@4.163.0 containers list`
   - `npx -y wrangler@4.163.0 containers delete <container-app-id>` (ONLY after verifying `/health`, `/mcp/server-card`, `/.well-known/mcp/server-card.json`, and live OAuth + MCP calls on `mcp.presscart.com`!).
4. **Rollback:** `npx -y wrangler@4.163.0 rollback` (or redeploy the prior release commit) if any issue appears before deleting the container app.

---

## 4. Phased Implementation Plan (Single PR, Clean Conventional Commits)

1. **Phase 1 — Dependencies, Zod v4 & Web-Standard Foundation:**
   - Upgrade deps (`@modelcontextprotocol/server@2.4.0`, `@modelcontextprotocol/core@2.4.0`, `hono`, `@hono/node-server`, `zod@^4.2.0`; remove `express`, `@types/express`, `@modelcontextprotocol/sdk`).
   - Add Web-Standard utils (`src/utils/base64.ts`, `src/utils/crypto.ts`, pure-JS `src/utils/network.ts`), refactor `src/env.ts` (`parseEnv` + `getProcessEnv`), update `src/utils/tool-context.ts`, `src/utils/article-urls.ts`, `src/utils/file-upload.ts`, `src/supabase-oauth.ts`, `src/analytics.ts`, and fix all Zod v4 breaks across `src/`.
2. **Phase 2 — Hono HTTP Layer, OAuth CORS/Rate-Limiting & Server Card:**
   - Rewrite `src/server-card.ts` (Web Crypto ETag, `/.well-known/mcp/server-card.json` + `/mcp/server-card`), `src/oauth-router.ts` (Hono + injectable rate limiter + OAuth CORS + route-scoped byte-capped parsers), `src/oauth-http.ts` (Web-Standard `verifyBearerToken` + `bearerAuthChallengeResponse`), `src/http-app.ts` (`createMcpHandler` stateless dual-era + Hono), `src/http-route-errors.ts`, and `src/http.ts` (`@hono/node-server`).
3. **Phase 3 — Role-Filtered `tools/list`, Skills over MCP, MRTR Elicitation & Full `outputSchema`:**
   - Add `src/skills/index.ts` (6 persona-scoped in-memory `SKILL.md` playbooks via `SkillsExtension.load(memorySkillFiles(...))`).
   - Add `src/utils/elicitation.ts` (capability-gated `inputRequired` + `createRequestStateCodec` HMAC argument-hash verification) and wire into `create_order`, `submit_article` (`pending-publishing`), and `replace_article_file`.
   - Add `src/tools/output-schemas.ts` and attach `outputSchema` to all 86 canonical tools.
   - Update `src/server.ts` (role-filtered registration via `has_publisher_team`, `cacheHints`, `staticToolsListCache` per variant, canonical `/mcp` instructions, Skills attachment).
4. **Phase 4 — Native Cloudflare Worker (`cloudflare/worker.ts` + `wrangler.jsonc`) & Verification:**
   - Replace `McpContainer` with stateless native Worker + `ctx.waitUntil(analytics.flush())` + Workers `ratelimits` + `nodejs_als`.
   - Update `.codex/rules/stack.md`, `.claude/rules/stack.md`, `README.md`, and `.env.example`.
   - Full TDD verification: `npm run check`, `npm test` (including updated integration, PBT, and new `cloudflare/worker.test.ts`), `npm run build`, and `npx -y wrangler@4.163.0 deploy --dry-run`.
5. **Phase 5 — Review Gate:**
   - Codex (`gpt-6.2-sol`, high reasoning, read-only) until **APPROVE** + 4 diff-scoped pre-PR reviewers (`dry-checker`, `security-reviewer`, `api-checker`, `general-code-reviewer`), then open PR against `staging` (do not merge without explicit user instruction).
