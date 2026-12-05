# Slice 3 Design Spec: MCP 2.0 Stateless Core & Native Cloudflare Workers

- **Date:** 2026-12-06
- **Branch:** `feat/slice3-mcp2-native-workers` (based on `staging` @ `a935f95`)
- **Repo:** `Presscart/presscart-mcp`
- **Target Runtime:** Native Cloudflare Workers (`workerd`) + Node.js ≥ 22 (`@hono/node-server` for local dev & tests)
- **Target Protocol & SDK:** MCP `2026-07-28` (`@modelcontextprotocol/server@2.4.0`, `@modelcontextprotocol/core@2.4.0`, `zod@^4.2.0`, `hono@^4.13.x`) with `legacy: 'stateless'` dual-era support for `2025-11-25` clients.

---

## 1. Goal, Breaking Changes & Non-Goals

### Goals
1. **Eliminate the singleton Cloudflare Container bottleneck & 60s cold starts:** Migrate `presscart-mcp` traffic from Express 5 + stateful `StreamableHTTPServerTransport` + singleton `McpContainer` Durable Object (`INSTANCE_NAME = 'main'`, 30-min keep-alive cron) to a **stateless native Cloudflare Worker** serving MCP `2026-07-28` and `2025-11-25` (`legacy: 'stateless'`) globally at the edge, while separating live traffic cutover from Durable Object retirement so `wrangler rollback` stays 100% functional through the bake window.
2. **Adopt MCP 2.0 (`2026-07-28`) capabilities safely with zero regressions for 2025-era OAuth clients:**
   - Dual-era `createMcpHandler` (`server/discover`, `Mcp-Method`/`Mcp-Name`, `cacheHints` with private per-user scoping on `/mcp`).
   - Role-filtered `tools/list` using Slice 2's authoritative `has_publisher_team` OAuth JWT claim (86 → 63 tools for buyer-only users).
   - **Skills over MCP** (`@modelcontextprotocol/server/ext/skills`, SEP-2640) served in-memory (`memorySkillFiles`) on `/mcp` with persona-aware visibility.
   - **Capability-gated, retry-safe MRTR Form Elicitation** (`inputRequired` + HMAC-signed `createRequestStateCodec`) on `create_order` backed by server-issued `Idempotency-Key` deduplication.
   - **Structured `outputSchema`** on all 86 canonical tools, explicitly modeling every terminal result branch (including cancellation, `PENDING_APPROVAL`, `{ records }`, and `{ value }`).
   - **Discovery & OAuth 2.1 hardening:** `/.well-known/mcp/server-card.json` Presscart alias alongside SEP-2127 `/mcp/server-card`, route-scoped OAuth CORS, explicit Cloudflare Workers `ratelimits` bindings for OAuth endpoints, and route-scoped body limits with zero middleware shadowing.
3. **Preserve 100% of locked security, directory, and analytics invariants**, including `workerd`-verified PostHog delivery tied to exchange completion and full MRTR field sanitization.

### Explicit Stateless Compatibility Contract & Migration Notes
Production (`wrangler.jsonc`) runs with `MCP_OAUTH_ENABLED="true"`, where every HTTP request already carries `Authorization: Bearer <jwt>`. Moving to stateless MCP 2.0 (`createMcpHandler` with `legacy: 'stateless'`) introduces two intentional HTTP contract changes compared to stateful v1:
1. **Direct API-token mode (`MCP_OAUTH_ENABLED=false`, local/self-hosted only):**
   - Previously, `src/http-app.ts:430` cached `X-Presscart-API-Token` in the in-memory `sessions` map on `initialize`, allowing subsequent requests to pass only `Mcp-Session-Id`.
   - Under stateless MCP, there is no server-side session table: **clients using `MCP_OAUTH_ENABLED=false` MUST send `X-Presscart-API-Token` on every authenticated MCP request** (which standard MCP HTTP clients like Claude Code, Cursor, Codex, and MCP Inspector already do when configured with static headers).
   - **Rollout & migration:** Production OAuth clients are unaffected. Document this contract change prominently in `README.md` and release notes, and return a clear actionable error when a direct-token tool call arrives without `X-Presscart-API-Token` (*"Send X-Presscart-API-Token on every request when MCP OAuth is disabled."*). Update `src/http-app.test.ts` to verify per-request header auth.
2. **Standalone `GET` and `DELETE` on `/mcp*`:**
   - Unauthenticated `GET` or `DELETE` when `MCP_OAUTH_ENABLED=true` runs the route's OAuth bearer guard **FIRST**, preserving the exact route-specific `401` + `WWW-Authenticate: Bearer ... resource_metadata="..."` challenge for RFC 9728 discovery probes.
   - After successful authentication (or when OAuth is disabled), `createMcpHandler` (`legacy: 'stateless'`) answers `GET` and `DELETE` with `405 Method Not Allowed` (valid per MCP 2025-11-25 and 2026-07-28 stateless transport specs; no standalone SSE stream or stateful session teardown exists).

### Explicit Non-Goals (Deferred / Out of Scope for Slice 3)
- **MCP Tasks (SEP-2663):** Verified against `@modelcontextprotocol/server@2.4.0` (`dist/src-DdvbAHrR.mjs:293,1799`) that 2025-11-25 `tasks/*` wire schemas are `@deprecated` with no SDK runtime and `tasks/get` is rejected on `2026-07-28` (`MethodNotSupportedByProtocolVersion`). Revisit once `@modelcontextprotocol/ext-tasks` ships.
- **MRTR Elicitation on `submit_article` and `replace_article_file`:** Neither `POST /teams/{slug}/articles/{id}/submit` (which can create comments on resubmission) nor `PUT /teams/{slug}/articles/{id}/file` (overwrite without `If-Match`) currently supports atomic upstream `Idempotency-Key` or optimistic-concurrency preconditions in `presscart-app`. Defer their MRTR wiring to Slice 4 alongside `presscart-app` atomic idempotency/precondition support so confirmed writes can never double-submit or silently clobber newer files on retry.
- **CIMD (`client_id_metadata_document_supported`) and RFC 9207 `iss` (`authorization_response_iss_parameter_supported`):** Upstream Supabase Auth requires DCR UUID `client_id`s and handles `/oauth/authorize` redirects back to `redirect_uri` directly. Advertising either flag without upstream Supabase support would break compliant OAuth clients.
- **>70 KB direct file uploads / presigned S3 PUT & MCP Apps (SEP-1865):** Slice 4. The 100 KB `/mcp*` JSON body cap and dashboard upload hint remain intact.
- **Staff MCP / Publisher in-app article review & publishing:** Permanently out of scope per locked product invariants.

---

## 2. Locked Invariants (Must Not Regress)

1. **Directory profiles (`/mcp/openai`, `/mcp/claude-directory`):**
   - Strictly locked at **10 read-only tools**, literal undecoded exact-path matching, strict `outputSchema` (`z.strictObject`), zero analytics param injection (`context: false`, `captureModel: false`, `enableConversationId: false`), `$mcp_response` / `$mcp_error_message` / `$mcp_input_requests` / `$mcp_input_responses` stripped in PostHog `beforeSend`, no Skills extension attached, no synthetic `Mcp-Session-Id` header, and isolated per-route OAuth audiences (`https://mcp.presscart.com/mcp/<profile>`).
2. **Publisher article review/approve/publish stays strictly in-app:** Never expose Google Doc links (`docs.google.com`) to publishers; `omitInternalArticleUrls()` and `audience` handling stay intact.
3. **Active-only tags & disclaimers:** `list_tags` and `list_disclaimers` remain strictly active-only with strict input schemas rejecting `include_archived`.
4. **Informational-only `update_outlet_niche`:** Sends only `{ acceptance, notes }`; never exposes `offered`.
5. **PostHog MCP Analytics redaction:** `content_base64`, `google_doc_url` variants, compliance responses/intents, notes, MRTR `$mcp_input_requests` / `$mcp_input_responses`, and `sanitizeSensitiveFields` / `sanitizeSensitiveText` protections remain 100% enforced.
6. **Zero hardcoded secrets or machine-local paths:** Secrets (`MCP_INTERNAL_AUTH_TOKEN`, `POSTHOG_KEY`, optional `MCP_REQUEST_STATE_SECRET`) remain Worker secrets / runtime env vars only.

---

## 3. Architecture Overview

### 3.1 Dependency & Validation Upgrade
| Package | Current | Slice 3 Target | Notes |
|---|---|---|---|
| MCP SDK | `@modelcontextprotocol/sdk@^1.32.2` | `@modelcontextprotocol/server@^2.4.0` + `@modelcontextprotocol/core@^2.4.0` | Native `workerd` shim (`./_shims` auto-selects `CfWorkerJsonSchemaValidator`), `createMcpHandler`, `SkillsExtension`, `inputRequired`, `createRequestStateCodec`, `verifyBearerToken` |
| HTTP Framework | `express@^5.2.1`, `@types/express` | `hono@^4.13.x` + `@hono/node-server@^1.19.x` | Web-Standard `Request`/`Response` native on Workers; `@hono/node-server` serves local `npm run dev` / `npm start` and Node integration tests |
| Validation | `zod@^3.25.76` | `zod@^4.2.0` | Required peer/direct dep of `@modelcontextprotocol/server@2.4.0` |
| Workers Testing | *(none — Node-only)* | `miniflare` (or `wrangler` unstable_dev / Miniflare API in devDependencies) | Real `workerd` smoke test gate executing OAuth, both MCP eras, and instrumented SSE |
| Analytics | `@posthog/mcp@^1.13.0`, `posthog-node@^6.6.0` | Unchanged (verified v2 + Zod v4 + `workerd` compatible) | Uses `flushAt: 1, flushInterval: 0` on Workers + post-exchange `ctx.waitUntil(...)` flush |
| Auth / JWT | `jose@^6.2.1` | Unchanged (pure Web Crypto + `fetch`) | Shared `createRemoteJWKSet` per isolate |

#### Zod v3 → v4 Migration Plan (Verified Sites)
1. `src/oauth-protocol.ts:40`: `z.record(z.unknown())` → `z.record(z.string(), z.unknown())`.
2. `src/oauth-protocol.ts:79,89`: `z.ZodIssueCode.custom` → `'custom'`.
3. `src/directory/output-schemas.ts:7`: `z.ZodObject<z.ZodRawShape, 'strict'>` → `z.ZodObject<z.ZodRawShape, z.core.$strict>`.
4. `src/directory/results.test.ts:456` & `src/directory/tools/index.test.ts:630`: Replace internal `schema._def.unknownKeys === 'strict'` check with Zod v4 strictness assertion (`schema.def.catchall instanceof z.ZodNever` plus behavioral unknown-key rejection test).
5. **UUID compatibility:** Define shared `uuidSchema = z.guid()` in `src/tools/schemas.ts` (matching Zod v3's exact 8-4-4-4-12 hex UUID contract without rejecting valid non-RFC4122 legacy/seeded UUIDs), and use `z.string().trim().pipe(z.email())` / `z.string().trim().pipe(z.url())` where `.trim()` precedes format validation (`src/tools/outlets.ts:340`, `src/tools/articles.ts:44`).
6. Modernize `.strict()` → `z.strictObject(...)` (or `.strict()`) and `.passthrough()` → `z.looseObject(...)` / `.loose()`.
7. Update `src/tools/publisher-tools.test.ts:151` if Zod v4's invalid-enum wording omits the echoed invalid value.
8. Wrap `registerTool` `inputSchema`s cleanly with `z.object(...)` so SDK v2 `StandardSchemaWithJSON` inference works with zero deprecation warnings.

---

### 3.2 Pure Web-Standard Runtime, Shared Runtime Factory & Per-Request Environment Injection

Remove all Node-only runtime dependencies from `src/` (except `src/http.ts`, which remains the thin Node HTTP launcher):

| Module | Change |
|---|---|
| `src/env.ts` | Export pure `parseEnv(source: Record<string, unknown>): AppEnv`, `AppEnv` type, `resolvePostHogProjectToken`, and optional `MCP_REQUEST_STATE_SECRET`. Export lazy `getProcessEnv()` (Node-only fallback for `src/http.ts` and unit tests; **never** called at module import time in Workers!). |
| `src/runtime-config.ts` *(new)* | **Shared runtime factory** extracted from `src/http.ts:90-202` (`buildHttpAppConfig(appEnv, runtimeHooks)`). Centralizes `MCP_SERVER_URL`, `MCP_OAUTH_ISSUER_URL`, `MCP_OAUTH_AUDIENCE`, `MCP_OAUTH_LEGACY_AUDIENCE`, `MCP_DIRECTORY_PROFILES`, `MCP_ALLOWED_HOSTS`, `MCP_ALLOWED_ORIGINS`, `MCP_REQUEST_STATE_SECRET ?? MCP_INTERNAL_AUTH_TOKEN` key derivation, and `PostHogMcpAnalyticsClient` creation so Node and Cloudflare Workers run the exact same validation logic with zero drift. |
| `src/utils/tool-context.ts` | Thread `runtimeEnv: RuntimeApiConfig` (`presscartApiUrl`, `presscartAppUrl`, `presscartApiTimeoutMs`, `mcpInternalAuthToken`), `protocolEra?: 'modern' | 'legacy'`, `canonicalResource?: string`, and `requestStateCodec` into `ServerOptions`. Default `runtimeEnv` lazily to `getProcessEnv()` only when omitted in unit tests. Read `extra?.http?.authInfo ?? extra?.authInfo`. |
| `src/utils/article-urls.ts`, `src/tools/orders.ts:507`, `src/tools/agreements.ts:210,310` | Thread `{ presscartAppUrl, presscartApiUrl }` from `ServerOptions.runtimeEnv` into `getPresscartAppUrl(runtimeEnv)`, `buildPublisherArticlePageUrl`, `buildCampaignArticlePageUrl`, checkout link builders (`orders.ts`), and onboarding/agreement URL builders (`agreements.ts`) so **zero** link builders rely on module-global `process.env` in Workers! |
| `src/utils/network.ts` | Replace `node:net` `isIP` with pure-JS RFC-compliant `isIpv4(value)` & `isIpv6(value)` helpers. |
| `src/utils/base64.ts` *(new)* | Pure-JS `decodeStrictBase64(value): Uint8Array`, `encodeBase64(bytes): string`, `utf8ByteLength(value): number` (`TextEncoder`), and `concatBytes(chunks, totalLength): Uint8Array`, replacing `node:buffer` and implicit global `Buffer` in `src/utils/file-upload.ts`, `src/oauth-router.ts`, and `src/oauth-protocol.ts`. |
| `src/utils/crypto.ts` *(new)* | Web Crypto `sha256Base64Url(input)`, `sha256Bytes(input)`, `sha256Hex(input)`, and fixed-length XOR `constantTimeEqual(a, b)` replacing `node:crypto` in `src/http-app.ts` and `src/server-card.ts`. |
| `src/analytics.ts` | Guard `.unref?.()` (safe in Workers where `setTimeout` returns a number); read `extra?.http?.authInfo ?? extra?.authInfo`; support `edgeMode?: boolean` (`flushAt: 1, flushInterval: 0` on Workers so zero background timers leak); sanitize/drop `$mcp_input_requests` and `$mcp_input_responses` in `sanitizeAnalyticsEvent`. |

---

### 3.3 Stateless Dual-Era HTTP Layer (Hono + `createMcpHandler`)

Replace `src/http-app.ts`, `src/http-route-errors.ts`, `src/oauth-http.ts`, `src/oauth-router.ts`, and `src/server-card.ts` with Web-Standard Hono handlers so the exact same `HttpApp` (`app.fetch(request)`) runs natively on Cloudflare Workers AND on Node.js via `@hono/node-server`.

#### Single Undecoded Path Classifier (`src/http-path.ts` *(new)*)
Hono 4.13's default router percent-decodes paths (`%6f` → `o`, `%2f` → `/`) even with `strict: true`. To guarantee **one exact-path decision** across routing, CORS, and OAuth audience selection:
- Extract the **raw, undecoded pathname** directly from `request.url` (literal substring between authority end and `?`/`#`, with zero `decodeURIComponent`).
- Central classifier `classifyRequestPath(rawPathname, enabledProfiles)` governs routing, CORS, and bearer-auth selection:
  - **Exact literal byte-for-byte match ONLY (no percent-decoding, no case folding, no trailing slash):**
    - Directory MCP endpoints: `/mcp/openai`, `/mcp/claude-directory` (only enabled profiles)
    - Directory OAuth protected-resource metadata: `/.well-known/oauth-protected-resource/mcp/<profile>`
    - Directory OAuth AS / OIDC metadata (when `translatorEnabled`): `/.well-known/oauth-authorization-server/mcp/<profile>`, `/.well-known/openid-configuration/mcp/<profile>`
    - OpenAI domain challenge: `/.well-known/openai-apps-challenge`
    - Server Card endpoints: `/mcp/server-card`, `/.well-known/mcp/server-card.json`
    - OAuth translator endpoints: `/oauth/authorize`, `/oauth/register`, `/oauth/token`
  - **Canonical case-insensitive + optional single trailing-slash tolerance ONLY (still rejecting percent-encoded bypasses):**
    - Canonical MCP endpoint: `/mcp` (accepts `/MCP`, `/mcp/`, rejects `/mcp%2f...`)
    - Canonical OAuth protected-resource metadata: `/.well-known/oauth-protected-resource`, `/.well-known/oauth-protected-resource/mcp`
    - Canonical OAuth AS / OIDC metadata (when `translatorEnabled`): `/.well-known/oauth-authorization-server`, `/.well-known/oauth-authorization-server/mcp`, `/.well-known/openid-configuration`, `/.well-known/openid-configuration/mcp`
- Test percent-encoded segments (`/mcp/open%61i`, `/.well-known/oauth-protected-resource/mcp/open%61i`, `/mcp%2fopenai`) in both Node and `workerd` suites.

#### Route Table & Exact Middleware Order
1. **Global Host Header Validation:** Runs on ALL routes using strict `parseHostHeader` / `allowedHosts` → `403` JSON-RPC `-32000`.
2. **OAuth Discovery & Translator Routes** (`src/oauth-router.ts`, mounted when `oauth` enabled):
   - **Translator-disabled gating preserved (`src/oauth-router.ts:196`):** When `translatorEnabled: false`, ONLY protected-resource metadata routes are registered; `/oauth/*`, `/.well-known/oauth-authorization-server*`, and `/.well-known/openid-configuration*` return `404`.
   - **Route-scoped OAuth CORS (never wildcard `/.well-known/*`):**
     - Attached ONLY to explicitly classified, registered OAuth discovery routes (`GET`, `HEAD`, `OPTIONS`): `Access-Control-Allow-Origin: *`, `Access-Control-Allow-Methods: GET, HEAD, OPTIONS`, `Access-Control-Allow-Headers: content-type, accept`, `Cache-Control: public, max-age=300` (`OPTIONS` → `204`). Unregistered/invalid directory aliases get `404` with zero CORS headers, and Server Card / OpenAI challenge routes keep their own distinct headers!
     - Attached ONLY to `/oauth/register` and `/oauth/token` (`POST`, `OPTIONS`, when `translatorEnabled`): `Access-Control-Allow-Origin: *`, `Access-Control-Allow-Methods: POST, OPTIONS`, `Access-Control-Allow-Headers: authorization, content-type`, `Access-Control-Expose-Headers: WWW-Authenticate, Retry-After`, `Access-Control-Max-Age: 86400` (`OPTIONS` → `204`). `/oauth/authorize` stays a top-level browser redirect (no XHR CORS).
   - **Transport security & peer verification:**
     - Workers runtime: trust `new URL(request.url).protocol === 'https:'` (Cloudflare edge TLS); allow loopback `http:` ONLY for local `wrangler dev` when hostname is loopback (`localhost`, `127.0.0.1`, `[::1]`) and never trust client-supplied `x-forwarded-proto`.
     - Node runtime (`@hono/node-server`): determine loopback strictly from the real socket peer (`remoteAddress` via `@hono/node-server` `getConnInfo` / incoming socket), and accept `x-forwarded-proto: https` ONLY when `trustProxy` is enabled AND the request came through the configured trusted proxy hop (matching Express `trust proxy: 1` semantics).
   - **Strict parsing & duplicate-field rejection (`src/oauth-router.test.ts:888`):**
     - 8 KB URL cap → `414`.
     - `/oauth/register`: strict `application/json`, 32 KB streaming byte cap before `JSON.parse` → `400`/`413` OAuth JSON `{ error: 'invalid_request', error_description: 'request body is invalid' }`.
     - `/oauth/token`: strict `application/x-www-form-urlencoded`, 16 KB streaming byte cap before parsing with `new URLSearchParams(bodyText)`. **Explicitly inspect every key with `params.getAll(key).length > 1` BEFORE building the plain object** and reject duplicates with `400 invalid_request`! Preserve `Cache-Control: no-store`, `Pragma: no-cache`, and `WWW-Authenticate: Basic realm="oauth/token"` on Basic auth failures.
     - Upstream Supabase responses remain capped at 64 KB (`readLimitedJson` with `concatBytes`).
   - **Production Rate-Limiting Contract (`OAuthRateLimiter`):**
     - Interface: `limit(endpoint: 'authorize' | 'register' | 'token', key: string): Promise<{ success: boolean; retryAfterSeconds: number }>`.
     - Cloudflare Workers uses three independent Workers `ratelimits` bindings with distinct `namespace_id`s:
       - `OAUTH_AUTHORIZE_LIMITER` (`namespace_id: "3101"`, `{ limit: 60, period: 60 }`)
       - `OAUTH_REGISTER_LIMITER` (`namespace_id: "3102"`, `{ limit: 20, period: 60 }`)
       - `OAUTH_TOKEN_LIMITER` (`namespace_id: "3103"`, `{ limit: 120, period: 60 }`)
     - *Semantics & failure contract:*
       - Workers rate limits are approximate and per-Cloudflare-location (colo).
       - Client IP in Workers comes exclusively from `CF-Connecting-IP`; if absent, bucket under `'unknown'` (never bypass limiting).
       - **Missing bindings in Workers when `MCP_OAUTH_TRANSLATOR_ENABLED=true`:** fail closed at runtime initialization with an explicit configuration error (never silently fall back to an isolate-local Map in production Workers!). The bounded 10k-entry in-memory limiter is used only when explicitly constructed for Node / local dev / unit tests.
       - **Runtime binding throw:** log sanitized error (no IP/token) and fail closed with `503` OAuth JSON `{ error: 'temporarily_unavailable', error_description: 'rate limiter unavailable' }` (`Cache-Control: no-store`, `Pragma: no-cache`).
       - **Limit exceeded (`success === false`):** Workers bindings do not expose remaining reset time, so emit `Retry-After: 60` (matching the 60s `period`) alongside the exact existing `429` OAuth JSON `{ error: 'temporarily_unavailable', error_description: 'request rate limit exceeded' }`, `Cache-Control: no-store`, `Pragma: no-cache`, and `Access-Control-Expose-Headers: WWW-Authenticate, Retry-After`!
3. **MCP Server Card Discovery** (`src/server-card.ts`):
   - Mounted before `/mcp` Origin/CORS middleware.
   - Served at BOTH:
     - `/mcp/server-card` (SEP-2127 `<streamable-http-url>/server-card` location)
     - `/.well-known/mcp/server-card.json` (Presscart compatibility alias; SEP-2127 also notes `/.well-known/ai-catalog.json` for domain discovery, while Presscart explicitly exposes `/.well-known/mcp/server-card.json` as an alias serving the identical card).
   - `GET`, `HEAD`, `OPTIONS` with `Access-Control-Allow-Origin: *`, `Access-Control-Allow-Methods: GET, HEAD, OPTIONS`, `Access-Control-Allow-Headers: Content-Type, If-None-Match`, `Access-Control-Expose-Headers: ETag`, `Cache-Control: public, max-age=3600`, Web Crypto SHA-256 strong `ETag` (cached per card URL), weak-ETag-aware `If-None-Match` → `304`, `Content-Type: application/mcp-server-card+json`, and `supportedProtocolVersions: [...SUPPORTED_PROTOCOL_VERSIONS]` (including `2026-07-28`).
4. **Health & OpenAI Domain Challenge:**
   - `GET /health` → `200 { ok: true }` (subject to Host validation).
   - `GET`/`HEAD /.well-known/openai-apps-challenge` (when configured): literal exact-path, `text/plain`, `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`; other methods → `405` with `Allow: GET, HEAD`.
5. **MCP Endpoints (`/mcp`, `/mcp/openai`, `/mcp/claude-directory`):**
   - Exact `Origin` reflection + `403` on disallowed `Origin`; `OPTIONS` preflight allows MCP 2.0 headers (`mcp-method`, `mcp-name`, `mcp-protocol-version`, `mcp-session-id`, `last-event-id`, `accept`, `authorization`, `content-type`, plus `x-presscart-api-token` only when OAuth is off).
   - **Authentication & method dispatch order:**
     - `POST`, `GET`, `DELETE` on a matched MCP path:
       - If `MCP_OAUTH_ENABLED=true`: reject `X-Presscart-API-Token` (`400`), then run route-specific `verifyBearerToken` / `bearerAuthChallengeResponse` (using `OAuthError(OAuthErrorCode.InvalidToken, ...)` from `SupabaseOAuthVerifier`) **before** dispatching to `createMcpHandler`. This guarantees unauthenticated `GET`/`DELETE` probes receive route-specific `401 WWW-Authenticate: Bearer ... resource_metadata="..."`, while authenticated `GET`/`DELETE` receive `createMcpHandler`'s stateless `405`.
       - If `MCP_OAUTH_ENABLED=false`: reject `Authorization` (`400`); if `X-Presscart-API-Token` is present, verify via `GET /auth/token` (60s bounded SHA-256 cache) and pass `authInfo` to `createMcpHandler`.
     - For `POST`: stream-read body with strict 100 KB byte cap (`413` JSON-RPC `-32000` with Presscart dashboard upload guidance; invalid JSON → `400` JSON-RPC `-32700`), then pass `{ authInfo, parsedBody }` to `createMcpHandler.fetch(request, { authInfo, parsedBody })`.
     - Other methods (`PUT`, `PATCH`, etc.) on matched MCP paths → `405` JSON-RPC `-32000 Method not allowed`.
   - **Body ownership & legacy PostHog session correlation (No `withMcpSessionHeader` double-read!):**
     - Do **NOT** wrap `createMcpHandler` with `@posthog/mcp`'s `withMcpSessionHeader` after reading `parsedBody` (calling `request.clone()` on a consumed body throws `TypeError`).
     - Instead, on canonical `/mcp` ONLY (when `analytics` is enabled, NEVER on directory routes or `2026-07-28` modern requests): inspect the already-parsed `parsedBody` — if it is a 2025-era `initialize` request (no `_meta['io.modelcontextprotocol/protocolVersion']`, no `mcp-method` header, and no inbound `mcp-session-id` header), mint a stateless PostHog session token using `@posthog/mcp`'s exported `encodeSessionId` + `newSessionId`, attach it to a cloned `Headers` request wrapper for `createMcpHandler.fetch(reqWithHeader, { authInfo, parsedBody })`, and stamp `Mcp-Session-Id` on the `200` response. Verify via tests that modern `2026-07-28` and directory responses carry NO synthetic `Mcp-Session-Id`.

---

### 3.4 Role-Filtered `tools/list` (`has_publisher_team`)

- `has_publisher_team` (extracted in `src/supabase-oauth.ts:137`) is strictly a **tool catalog selector**; team-level authorization remains enforced in `presscart-app` API on every tool call (critical for dual-role mixed-team accounts and tokens without the claim).
- `resolveToolCatalogMode(authInfo)`:
  - `authInfo?.extra?.has_publisher_team === false` → `'client'` (omits the **23** strictly publisher-only tools → **63 tools**).
  - `true` or `undefined` → `'all'` (**all 86 tools**).
- **23 Strictly Publisher-Only Tools (omitted in `'client'` mode):**
  - `outlets.ts` (11): `list_outlets`, `get_outlet`, `create_outlet`, `update_outlet`, `update_outlet_niche`, `get_outlet_statistics`, `start_outlet_domain_verification`, `verify_outlet_domain`, `get_outlet_authorization`, `submit_outlet_authorization`, `get_publisher_scoreboard`
  - `outlet-channels.ts` (4): `list_outlet_channels`, `create_outlet_channel`, `update_outlet_channel`, `delete_outlet_channel`
  - `products.ts` (5): `list_products`, `get_product`, `create_product`, `update_product`, `set_product_active`
  - `orders.ts` (1): `list_order_items`
  - `articles.ts` (1): `list_publisher_articles`
  - `agreements.ts` (1): `get_publisher_agreement_status`
- **4 Shared/Crossover Tools Kept in `'client'` Mode:** `list_tags`, `list_disclaimers`, `list_product_types`, `get_publisher_onboarding_status`.
- **`cacheHints` & `staticToolsListCache`:**
  - Canonical `/mcp`: `cacheHints: { 'server/discover': { ttlMs: 300_000, cacheScope: 'public' }, 'tools/list': { ttlMs: 60_000, cacheScope: 'private' } }`.
  - Directory routes: `cacheHints: { 'server/discover': { ttlMs: 300_000, cacheScope: 'public' }, 'tools/list': { ttlMs: 300_000, cacheScope: 'public' } }`.
  - `staticToolsListCache` keys by `legacy:all`, `legacy:client`, `openai:...`, `claude-directory:...`, registered via `server.server.setRequestHandler('tools/list', ...)` BEFORE `instrumentPresscartMcpServer` so `_wrapHandler` preserves `cacheHints` and `@posthog/mcp` still observes every listing.

---

### 3.5 Skills Over MCP (SEP-2640, `@modelcontextprotocol/server/ext/skills`)

- Two isolate-cached `SkillCatalog` instances built lazily via `SkillsExtension.load(memorySkillFiles(...), { prefix: 'presscart', cacheHint: { ttlMs: 300_000, cacheScope: 'private' }, strict: true })`, attached ONLY to canonical `/mcp` (never directory profiles):
  - **`client` catalog (4 skills, `mode === 'client'`):** `discover-and-order-placements`, `manage-campaigns-and-articles`, `check-order-status`, `report-campaign-progress`.
  - **`all` catalog (6 skills, `mode === 'all'`):** the 4 client skills + `manage-publisher-catalog`, `track-publisher-fulfillment-and-earnings`.
- Add concise canonical `/mcp` server `instructions` referencing the `presscart` Skills catalog, role-scoped tools, in-app publisher editorial boundaries, and order confirmation rules.

---

### 3.6 Capability-Gated, Retry-Safe MRTR Form Elicitation (`create_order`)

Protect the highest-stakes financial mutation — **`create_order`** — with MCP `2026-07-28` form elicitation backed by upstream atomic `Idempotency-Key` deduplication (`POST /teams/{slug}/orders/checkout`).

1. **SDK Wiring & Capability Check:**
   - Pass `era: ctx.era` from `createMcpHandler` into `createPresscartMcpServer` → `ServerOptions.protocolEra`.
   - Configure `McpServer`'s `requestState: { verify: codec.verify }` explicitly using `createRequestStateCodec<OrderConfirmationState>({ key, ttlSeconds: 600, bind })`.
   - Derive `key` (32-byte `Uint8Array`) via `SHA-256("presscart-mcp:mrtr-request-state:v1:" + secret)` from `MCP_REQUEST_STATE_SECRET ?? MCP_INTERNAL_AUTH_TOKEN`.
   - **Strict principal + resource binding (`bind(ctx)`):**
     - Include `canonicalResource` + `ctx.mcpReq.method` + verified principal:
       - OAuth mode: `oauth:${clientId}:${sub}:${oauth_grant_id}` (all 3, matching `src/oauth-http.ts:83`!).
       - Direct-token mode: `api_token:${sha256Hex(authInfo.token)}` (verified credential hash, distinguishing distinct keys belonging to the same `team_id`!).
   - Read client capabilities from `ctx.mcpReq.envelope?.clientCapabilities ?? server.server.getClientCapabilities()`. Form elicitation is supported iff `protocolEra === 'modern'` AND `isRecord(caps?.elicitation) && (caps.elicitation.form !== undefined || Object.keys(caps.elicitation).length === 0)`.
2. **Continuation-First Execution Flow (Cannot Be Bypassed by Capability Downgrade!):**
   - **Step A — Check incoming continuation FIRST** (before any direct-execution fallback!):
     - Let `hasContinuation = ctx.mcpReq.inputResponses !== undefined || ctx.mcpReq.requestState() !== undefined`.
     - If `hasContinuation`:
       - Verify `requestState` was decoded by `McpServer` (`verifiedState = ctx.mcpReq.requestState<OrderConfirmationState>()`) and matches `{ tool: 'create_order', argsHash: currentArgsHash, operationId }`.
       - If `verifiedState` is missing or `argsHash` mismatches (e.g., unsigned `inputResponses` without signed `requestState`, or caller tampered with `line_items`/`apply_credits` between rounds):
         - If client currently supports form elicitation → mint a fresh signed `requestState` and re-elicit confirmation.
         - If client dropped elicitation capability on retry → return a non-executing tool error (`Confirmation state is invalid or no longer matches the order arguments; restart create_order.`) — **NEVER** fall through to direct execution!
       - Inspect `const reply = inputResponse(ctx.mcpReq.inputResponses, 'confirm')`:
         - If `reply.kind === 'elicit' && (reply.action === 'decline' || reply.action === 'cancel')` → return `{ cancelled: true, message: 'Order creation was cancelled by the user.' }` without calling Presscart API.
         - Validate accepted payload with `acceptedContent(ctx.mcpReq.inputResponses, 'confirm', z.object({ confirm: z.boolean() }))`:
           - If `accepted?.confirm === false` → return `{ cancelled: true, message: 'Order creation was not confirmed.' }` without calling Presscart API.
           - If `accepted?.confirm !== true` (missing/malformed reply) → re-elicit (if capable) or fail closed without executing.
         - If `accepted.confirm === true` AND `verifiedState` matches → proceed to Step C using **`effectiveIdempotencyKey = input.idempotency_key ?? verifiedState.operationId`**!
   - **Step B — Initial call (`!hasContinuation`):**
     - If `protocolEra === 'modern'` AND client supports form elicitation AND `requestStateCodec` is configured:
       - Mint `operationId = crypto.randomUUID()` and seal `{ tool: 'create_order', argsHash, operationId }` via `codec.mint(state, ctx)`.
       - Build a sanitized, PII/URL-free confirmation prompt naming `team_slug`, `profile_id`, total line items / quantities, and `apply_credits` (explicitly noting whether Team Credits may auto-pay immediately vs Stripe checkout).
       - Return `inputRequired({ inputRequests: { confirm: inputRequired.elicit({ message, requestedSchema: z.object({ confirm: z.boolean().describe('Confirm placing this Presscart order') }) }) }, requestState })`.
     - Otherwise (2025-era `legacy` clients, modern clients without `elicitation.form`, or local dev without secret): proceed directly to Step C (100% backward compatible).
   - **Step C — Atomic Retry-Safe Upstream Execution:**
     - Call `POST /teams/{slug}/orders/checkout` with `Idempotency-Key: effectiveIdempotencyKey` (always present on MRTR-confirmed calls!).
     - **Lost-response & replay outcome:** Because `operationId` is sealed inside the signed `requestState` and forwarded as `Idempotency-Key`, retrying the confirmed round across any Cloudflare Worker isolate within the 10-minute TTL hits Presscart API's atomic `Idempotency-Key` deduplication and returns the original order instead of creating a duplicate charge. If the caller alters arguments with the same key, Presscart API rejects with `422 IDEMPOTENCY_KEY_MISMATCH`.
3. **Required MRTR Test Cases:**
   - Happy path (round 1 `inputRequired` → round 2 `confirm: true` → `Idempotency-Key` forwarded → retry replays exact same `Idempotency-Key`).
   - Decline (`action: 'decline'`), cancel (`action: 'cancel'`), and accept with `confirm: false` → all return `{ cancelled: true, message }` with 0 API calls.
   - Retry with `inputResponses` but missing/tampered/expired/wrong-principal `requestState` → rejected (`-32602` or fail-closed), 0 API calls.
   - Retry where client downgrades/drops `elicitation.form` while carrying `inputResponses` → fail-closed, 0 API calls.
   - Retry where arguments change (`quantity` or `apply_credits` altered after confirmation) → re-elicits or fails closed, 0 API calls.
   - Legacy `2025-11-25` client and modern client without `elicitation.form` → direct execution unchanged.

---

### 3.7 Full `outputSchema` Coverage Across All 86 Canonical Tools

- Add `src/tools/output-schemas.ts` defining reusable **Zod v4 `z.looseObject(...)`** output schemas for all 86 canonical tools.
- **Terminal Result Variant Inventory (Mandatory Before Enabling Output Validation on Writes):**
  - Every `jsonResult(data)` call emits `structuredContent`:
    - Plain object → the object itself (`z.looseObject(...)`)
    - Array → `{ records: [...] }` (`z.looseObject({ records: z.array(z.unknown()) })`)
    - Empty / `204` / `null` / scalar → `{ value: ... }` (`z.looseObject({ value: z.unknown() })`)
  - Every tool's `outputSchema` MUST accept ALL its real terminal branches (so `McpServer.validateToolOutput()` NEVER throws after a backend write already committed!):
    - `create_order`: `z.union([orderCheckoutOutputSchema, orderPendingApprovalOutputSchema, cancelledActionOutputSchema])` (all `z.looseObject`, covering paid/unpaid checkout, `202 PENDING_APPROVAL`, and MRTR `{ cancelled: true, message }`).
    - Write/delete/archive tools that may receive empty/scalar or entity API responses (`delete_file`, `delete_attachment`, `archive_folder`, `archive_comment`, `delete_outlet_channel`, `mark_comment_mentions_read`, etc.): `mutationResultOutputSchema = z.looseObject({})` (accepts both object entities and `{ value: ... }` scalar/empty responses cleanly!).
    - Paginated list tools: `paginatedListOutputSchema = z.looseObject({ records: z.array(z.unknown()).optional(), total_records: z.number().nullish(), page: z.number().nullish(), next_page: z.number().nullish() })` (or exact domain fields with `.nullish()`/`.optional()`).
    - Array-returning tools: `recordsListOutputSchema = z.looseObject({ records: z.array(z.unknown()) })`.
    - Detailed existing schemas (`get_user`, `add_order_items_to_campaign`) preserved as `z.looseObject(...)`.
- **Verification Gate:** Unit test asserting 86/86 canonical tools + 10/10 directory tools declare `outputSchema`, PLUS real end-to-end `McpServer` `tools/call` tests exercising `validateToolOutput()` across both `2026-07-28` and `2025-11-25` eras for normal responses, `PENDING_APPROVAL`, MRTR cancellation, array `{ records }`, and empty/scalar `{ value }`!

---

### 3.8 PostHog Edge Delivery, MRTR Sanitization & Native Cloudflare Worker Cutover

#### PostHog Exchange-Completion Flushing & Redaction
1. **Exchange-completion flushing (fixing SSE race!):**
   - `createMcpHandler.fetch(...)` can return an SSE `Response` (e.g., legacy `2025-11-25` streaming POST or modern SSE upgrade) while the underlying tool handler is still executing and `@posthog/mcp` has not yet captured `$mcp_tool_call`!
   - In `src/http-app.ts` / `cloudflare/worker.ts`:
     - Track active in-request MCP captures via an `onRequestComplete` promise tied to the response lifecycle:
       - For non-streaming JSON responses: `createMcpHandler.fetch(...)` settles only after the tool handler & PostHog capture finish → `ctx.waitUntil(analytics.flush())` runs strictly after capture!
       - For streaming `text/event-stream` responses: wrap `response.body` with a lightweight pass-through `TransformStream` whose completion promise settles on stream end, abort/cancel, or error, and schedule `ctx.waitUntil(streamDone.then(() => analytics.flush()).catch(...))`!
   - Test both delayed (e.g. 50–100ms) tool calls and client-aborted SSE calls under real `workerd` (Miniflare) to prove PostHog events are captured and flushed cleanly.
2. **MRTR Telemetry Redaction (`src/analytics.ts`):**
   - Update `sanitizeAnalyticsEvent` to handle `@posthog/mcp`'s `$mcp_input_requests` and `$mcp_input_responses` properties:
     - On directory profiles (`profile !== 'legacy'`): `delete properties.$mcp_input_requests; delete properties.$mcp_input_responses;`.
     - On canonical `/mcp`: sanitize both through `sanitizeAnalyticsPayload(..., { parseJsonStrings: true })` (stripping sensitive keys, Google Doc URLs, Stripe checkout links, emails, notes, `content_base64`).
   - Also ensure the fail-closed `catch` block in `sanitizeAnalyticsEvent` deletes `$mcp_input_requests` and `$mcp_input_responses`.

#### Two-Stage Cloudflare Workers Cutover & Rollback Plan (Critical Safety)
Because Cloudflare **blocks `wrangler rollback` across a Durable Object lifecycle change** (including declarative `exports` `"state": "deleted"` tombstones), Slice 3 explicitly separates **traffic cutover** from **Durable Object retirement**:

- **Stage 1 (THIS PR — Zero-Downtime, 100% Reversible Traffic Cutover):**
  - `cloudflare/worker.ts`:
    - `default.fetch(request, env, ctx)` serves **100% of live traffic natively** via the stateless Hono + `createMcpHandler` app (cached per isolate keyed by env fingerprint so JWKS, verified token cache, `SkillCatalog`, and `staticToolsListCache` stay warm across requests).
    - Exports an inert `export class McpContainer extends DurableObject<Env> {}` stub (never invoked by live traffic) so there is **ZERO Durable Object lifecycle change** in Stage 1.
    - Retains `cloudflare/forwarding.ts`, `cloudflare/readiness.ts`, and their existing unit/PBT tests untouched until Stage 2 retirement (preserving rollback parity and keeping `historical-bugs-directory-oauth.pbt.test.ts` green).
  - `wrangler.jsonc`:
    - Adds `"compatibility_flags": ["nodejs_als"]` (for `@posthog/mcp` `AsyncLocalStorage` scoping).
    - Adds the 3 OAuth `"ratelimits"` bindings (`OAUTH_AUTHORIZE_LIMITER`, `OAUTH_REGISTER_LIMITER`, `OAUTH_TOKEN_LIMITER` with distinct `namespace_id`s `"3101"`, `"3102"`, `"3103"`).
    - Removes `"triggers": { "crons": ["*/30 * * * *"] }` and removes `"containers"` (stops Docker builds and 30-min container keep-alive pings immediately).
    - Temporarily retains `"durable_objects": { "bindings": [{ "name": "MCP_CONTAINER", "class_name": "McpContainer" }] }` and `"exports": { "McpContainer": { "type": "durable-object", "storage": "sqlite" } }` (zero DO lifecycle boundary crossed!).
  - **Stage 1 Rollback:** `npx -y wrangler@4.163.0 rollback` works immediately and cleanly back to the prior Container-forwarding Worker version because no DO lifecycle change occurred! *(Alternative blue-green option also documented in README: deploy to a separate `presscart-mcp-edge` Worker and switch the `mcp.presscart.com` custom domain reversibly in Cloudflare Dashboard.)*
- **Stage 2 (Follow-Up Retirement PR After Stage 1 Bake Window Is Verified Live):**
  1. Remove `cloudflare/forwarding.ts`, `cloudflare/readiness.ts`, their tests, the inert `McpContainer` class export, and `durable_objects.bindings`; set `"exports": { "McpContainer": { "type": "durable-object", "storage": "sqlite", "state": "deleted" } }` in `wrangler.jsonc` and deploy (`npx wrangler deploy`) to drop the DO SQLite namespace.
  2. Delete the orphaned Container application to stop Container billing: `npx wrangler containers list` → `npx wrangler containers delete <container-app-id>`.
  3. On the next deploy, remove the `"state": "deleted"` tombstone from `wrangler.jsonc`.

#### Verification & `workerd` Release Gate
1. `npm run check`: typechecks `tsconfig.json`, `cloudflare/tsconfig.json`, and `cloudflare/tsconfig.test.json` (updated to include `cloudflare/worker.ts` & `cloudflare/worker.test.ts`).
2. `npm test`: full `node:test` + `fast-check` PBT suite across `src/**/*.test.ts` and `cloudflare/**/*.test.ts`.
3. **Real `workerd` smoke test gate (`npm run test:worker`, also included in CI / verification):** bundles `cloudflare/worker.ts` (using `wrangler` / `esbuild` + `miniflare` running real `workerd`) and verifies inside `workerd`:
   - `/health`, `/mcp/server-card`, `/.well-known/mcp/server-card.json`
   - OAuth discovery + CORS + duplicate form-field rejection + Workers `ratelimits` `429` (`Retry-After: 60`)
   - Percent-encoded directory rejection (`/mcp/open%61i` → `404`)
   - MCP `2026-07-28` (`server/discover`, role-filtered `tools/list`, Skills over MCP, MRTR `create_order` elicitation + `Idempotency-Key` replay)
   - MCP `2025-11-25` (`legacy: 'stateless'` `initialize` → `tools/list` → `tools/call`)
   - Delayed & aborted SSE tool call PostHog flush delivery inside `workerd`!
4. `npm run build` (`tsc -p tsconfig.build.json`) + `npx -y wrangler@4.163.0 deploy --dry-run --outdir /tmp/presscart-mcp-dry`.

---

## 4. Phased Implementation Plan (Single PR, Clean Conventional Commits)

1. **Phase 1 — Dependencies, Zod v4 & Web-Standard Core:**
   - Upgrade `@modelcontextprotocol/server@2.4.0`, `@modelcontextprotocol/core@2.4.0`, `hono`, `@hono/node-server`, `zod@^4.2.0` (drop `express`, `@types/express`, `@modelcontextprotocol/sdk`).
   - Add `src/utils/base64.ts`, `src/utils/crypto.ts`, pure-JS `src/utils/network.ts`, `src/runtime-config.ts`; refactor `src/env.ts`, `src/utils/tool-context.ts`, `src/utils/article-urls.ts` (+ `orders.ts` & `agreements.ts` app-URL threading), `src/utils/file-upload.ts`, `src/supabase-oauth.ts`, `src/analytics.ts` (including `$mcp_input_requests`/`$mcp_input_responses` sanitization); apply all Zod v4 fixes.
2. **Phase 2 — Hono HTTP Layer, Exact Path Classifier, OAuth CORS/Rate-Limiting & Server Card:**
   - Add `src/http-path.ts` (single undecoded path classifier).
   - Port `src/server-card.ts`, `src/oauth-router.ts` (duplicate-field check, Workers rate-limit contract, scoped CORS), `src/oauth-http.ts`, `src/http-app.ts` (`createMcpHandler` stateless dual-era, SSE completion flush hook, `parsedBody` legacy PostHog session header without `request.clone()`), `src/http-route-errors.ts`, and `src/http.ts` (`@hono/node-server`).
3. **Phase 3 — Role-Filtered `tools/list`, Skills Over MCP, Retry-Safe `create_order` MRTR & Full `outputSchema`:**
   - Add `src/skills/index.ts` (6 persona-scoped in-memory `SKILL.md` playbooks).
   - Add `src/utils/elicitation.ts` (continuation-first, principal+resource-bound HMAC `createRequestStateCodec`, server-issued `operationId` → `Idempotency-Key`) and wire into `create_order`.
   - Add `src/tools/output-schemas.ts` covering all 86 canonical tools and every terminal result branch, verified via real `McpServer` round-trips in both eras.
   - Update `src/server.ts` (`has_publisher_team` filtering, `cacheHints`, variant-keyed `staticToolsListCache`, canonical `/mcp` instructions, Skills attachment).
4. **Phase 4 — Stage 1 Native Cloudflare Worker, `workerd` Smoke Suite & Docs:**
   - Update `cloudflare/worker.ts` (native stateless `fetch` + inert `McpContainer` stub for Stage 1 rollback safety), `cloudflare/env.d.ts`, `cloudflare/tsconfig.json`, `cloudflare/tsconfig.test.json`, and `wrangler.jsonc` (`nodejs_als`, `ratelimits`, remove `containers`/`crons`, retain Stage 1 `exports.McpContainer`).
   - Add real `workerd` Miniflare smoke test (`cloudflare/worker.workerd.test.ts` + `npm run test:worker`) and update `.codex/rules/stack.md`, `.claude/rules/stack.md`, `README.md`, and `.env.example`.
5. **Phase 5 — Verification & Review Gate:**
   - Run `npm run check`, `npm test`, `npm run test:worker`, `npm run build`, and `wrangler deploy --dry-run`.
   - Run Codex (`gpt-6.2-sol`, high reasoning, read-only) until **APPROVE** + 4 diff-scoped pre-PR reviewers, then open PR against `staging` (do not merge without explicit user instruction).
