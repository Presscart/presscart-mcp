# Slice 3 Design Spec: MCP 2.0 Stateless Core & Native Cloudflare Workers

- **Date:** 2026-12-06
- **Branch:** `feat/slice3-mcp2-native-workers` (based on `staging` @ `a935f95`)
- **Repo:** `Presscart/presscart-mcp`
- **Target Runtime:** Native Cloudflare Workers (`workerd`) + Node.js ≥ 22 (`@hono/node-server` for local dev & tests)
- **Target Protocol & SDK:** MCP `2026-07-28` (`@modelcontextprotocol/server@2.4.0`, `@modelcontextprotocol/core@2.4.0`, `zod@^4.2.0`, `hono@^4.13.x`) with `legacy: 'stateless'` dual-era support for `2025-11-25` clients.

---

## 1. Goal, Breaking Changes & Non-Goals

### Goals
1. **Eliminate the singleton Cloudflare Container bottleneck & 60s cold starts:** Migrate `presscart-mcp` traffic from Express 5 + stateful `StreamableHTTPServerTransport` + singleton `McpContainer` Durable Object (`INSTANCE_NAME = 'main'`, 30-min keep-alive cron) to a **stateless native Cloudflare Worker** serving MCP `2026-07-28` and `2025-11-25` (`legacy: 'stateless'`) globally at the edge, while separating live traffic cutover (Stage 1) from Durable Object retirement (Stage 2) so rollback remains verified and reversible through the bake window.
2. **Adopt MCP 2.0 (`2026-07-28`) capabilities safely with zero regressions for 2025-era OAuth clients:**
   - Dual-era `createMcpHandler` (`server/discover`, `Mcp-Method`/`Mcp-Name`, `cacheHints` with private per-user scoping on `/mcp`).
   - Role-filtered `tools/list` using Slice 2's authoritative `has_publisher_team` OAuth JWT claim (86 → 63 tools for buyer-only users).
   - **Skills over MCP** (`@modelcontextprotocol/server/ext/skills`, SEP-2640) served in-memory (`memorySkillFiles`) on `/mcp` with persona-aware visibility.
   - **Structured `outputSchema`** on all 86 canonical tools, explicitly modeling every terminal result branch (including checkout, `PENDING_APPROVAL`, `{ records }`, and `{ value }`).
   - **Discovery & OAuth 2.1 hardening:** `/.well-known/mcp/server-card.json` Presscart alias alongside SEP-2127 `/mcp/server-card`, route-scoped OAuth CORS, explicit Cloudflare Workers `ratelimits` bindings for OAuth endpoints, and route-scoped body limits with zero middleware shadowing.
3. **Preserve 100% of locked security, directory, and analytics invariants**, including `workerd`-verified PostHog delivery tied to request-handler + stream completion and forward-compatible MRTR telemetry redaction (`$mcp_input_requests`, `$mcp_input_responses`).

### Explicit Stateless Compatibility Contract & Migration Notes
Production (`wrangler.jsonc`) runs with `MCP_OAUTH_ENABLED="true"`, where every HTTP request already carries `Authorization: Bearer <jwt>`. Moving to stateless MCP 2.0 (`createMcpHandler` with `legacy: 'stateless'`) introduces two intentional HTTP contract changes compared to stateful v1:
1. **Direct API-token mode (`MCP_OAUTH_ENABLED=false`, local/self-hosted only):**
   - Previously, `src/http-app.ts:430` cached `X-Presscart-API-Token` in the in-memory `sessions` map on `initialize`, allowing subsequent requests to pass only `Mcp-Session-Id`.
   - Under stateless MCP, there is no server-side session table: **clients using `MCP_OAUTH_ENABLED=false` MUST send `X-Presscart-API-Token` on every authenticated MCP request** (matching standard MCP HTTP clients like Claude Code, Cursor, Codex, and MCP Inspector configured with static headers).
   - **Rollout & migration:** Production OAuth clients are unaffected. Document this contract change prominently in `README.md` and release notes, and return a clear actionable error when a direct-token tool call arrives without `X-Presscart-API-Token` (*"Send X-Presscart-API-Token on every request when MCP OAuth is disabled."*). Update `src/http-app.test.ts` to verify per-request header auth.
2. **Standalone `GET` and `DELETE` on `/mcp*`:**
   - Unauthenticated `GET` or `DELETE` when `MCP_OAUTH_ENABLED=true` runs the route's OAuth bearer guard **FIRST**, preserving the exact route-specific `401` + `WWW-Authenticate: Bearer ... resource_metadata="..."` challenge for RFC 9728 discovery probes.
   - After successful authentication (or when OAuth is disabled), `createMcpHandler` (`legacy: 'stateless'`) answers `GET` and `DELETE` with `405 Method Not Allowed` (valid per MCP 2025-11-25 and 2026-07-28 stateless transport specs; no standalone SSE stream or stateful session teardown exists).

### Explicit Non-Goals (Deferred / Out of Scope for Slice 3)
- **MRTR Form Elicitation on write tools (`create_order`, `submit_article`, `replace_article_file`):** Deferred to **Slice 4** (which already spans `presscart-app` + `presscart-mcp`) for concrete, verified backend retry-safety reasons:
  1. `presscart-app` `hold-order-for-approval.ts:69` (`PENDING_APPROVAL` branch of `POST /teams/{slug}/orders/checkout`) creates the approval record and sends notification email outside the order transaction that attaches `api_idempotency_keys`, so a crash before storing the `202` response cannot recover the approval on replay, and an in-flight claim (`409 idempotency_key_in_flight`) can outlive the confirmation window (`api-idempotency-key-store.ts:88`).
  2. `POST /teams/{slug}/articles/{id}/submit` (which can create comments on resubmission) and `POST /teams/{slug}/articles/{id}/replace-file` (unconditional overwrite) do not yet accept upstream `Idempotency-Key` or `If-Match` preconditions.
  3. **Slice 4 forward-note:** Once `presscart-app` adds atomic idempotency persistence for `hold-order-for-approval.ts` (and preconditions on article submit/replace), Slice 4 will enable `inputRequired` + `createRequestStateCodec` scoped to supported OAuth `'mcp'` checkout sessions, using `ctx.mcpReq.envelope?.[CLIENT_CAPABILITIES_META_KEY]`, synchronous `bind`, strict continuation-first capability validation, and explicit handling of `409 idempotency_key_in_flight` and `422 idempotency_key_reused` (never auto-minting a fresh key on `422`). Meanwhile, Slice 3 already adds `$mcp_input_requests` / `$mcp_input_responses` redaction in `src/analytics.ts` so PostHog sanitization is ready ahead of Slice 4.
- **MCP Tasks (SEP-2663):** Verified against `@modelcontextprotocol/server@2.4.0` (`dist/src-DdvbAHrR.mjs:293,1799`) that 2025-11-25 `tasks/*` wire schemas are `@deprecated` with no SDK runtime and `tasks/get` is rejected on `2026-07-28` (`MethodNotSupportedByProtocolVersion`). Revisit once `@modelcontextprotocol/ext-tasks` ships.
- **CIMD (`client_id_metadata_document_supported`) and RFC 9207 `iss` (`authorization_response_iss_parameter_supported`):** Upstream Supabase Auth requires DCR UUID `client_id`s and handles `/oauth/authorize` redirects back to `redirect_uri` directly. Advertising either flag without upstream Supabase support would break compliant OAuth clients.
- **>70 KB direct file uploads / presigned S3 PUT & MCP Apps (SEP-1865):** Slice 4. The 100 KB `/mcp*` JSON body cap and dashboard upload hint remain intact.
- **Staff MCP / Publisher in-app article review & publishing:** Permanently out of scope per locked product invariants.

---

## 2. Locked Invariants (Must Not Regress)

1. **Directory profiles (`/mcp/openai`, `/mcp/claude-directory`):**
   - Strictly locked at **10 read-only tools**, literal undecoded exact-path matching (in-Worker defense-in-depth + Cloudflare public ingress verification), strict `outputSchema` (`z.strictObject`), zero analytics param injection (`context: false`, `captureModel: false`, `enableConversationId: false`), `$mcp_response` / `$mcp_error_message` / `$mcp_input_requests` / `$mcp_input_responses` stripped in PostHog `beforeSend`, no Skills extension attached, no synthetic `Mcp-Session-Id` header, and isolated per-route OAuth audiences (`https://mcp.presscart.com/mcp/<profile>`).
2. **Publisher article review/approve/publish stays strictly in-app:** Never expose Google Doc links (`docs.google.com`) to publishers; `omitInternalArticleUrls()` and `audience` handling stay intact.
3. **Active-only tags & disclaimers:** `list_tags` and `list_disclaimers` remain strictly active-only with strict input schemas rejecting `include_archived`.
4. **Informational-only `update_outlet_niche`:** Sends only `{ acceptance, notes }`; never exposes `offered`.
5. **PostHog MCP Analytics redaction:** `content_base64`, `google_doc_url` variants, compliance responses/intents, notes, `$mcp_input_requests` / `$mcp_input_responses`, and `sanitizeSensitiveFields` / `sanitizeSensitiveText` protections remain 100% enforced.
6. **Zero hardcoded secrets or machine-local paths:** Secrets (`MCP_INTERNAL_AUTH_TOKEN`, `POSTHOG_KEY`) remain Worker secrets / runtime env vars only.

---

## 3. Architecture Overview

### 3.1 Dependency & Validation Upgrade
| Package | Current | Slice 3 Target | Notes |
|---|---|---|---|
| MCP SDK | `@modelcontextprotocol/sdk@^1.32.2` | `@modelcontextprotocol/server@^2.4.0` + `@modelcontextprotocol/core@^2.4.0` | Native `workerd` shim (`./_shims` auto-selects `CfWorkerJsonSchemaValidator`), `createMcpHandler`, `SkillsExtension`, `verifyBearerToken`, `bearerAuthChallengeResponse` |
| HTTP Framework | `express@^5.2.1`, `@types/express` | `hono@^4.13.x` + `@hono/node-server@^1.19.x` | Web-Standard `Request`/`Response` native on Workers; `@hono/node-server` serves local `npm run dev` / `npm start` and Node integration tests |
| Validation | `zod@^3.25.76` | `zod@^4.2.0` | Required peer/direct dep of `@modelcontextprotocol/server@2.4.0` |
| Workers Testing | *(none — Node-only)* | `miniflare` + `esbuild` (devDependencies) | Real `workerd` smoke test gate executing OAuth, both MCP eras, and instrumented SSE |
| Analytics | `@posthog/mcp@^1.13.0`, `posthog-node@^6.6.0` | Unchanged (verified v2 + Zod v4 + `workerd` compatible) | Uses `flushAt: 1, flushInterval: 0` on Workers + post-capture `ctx.waitUntil(...)` flush |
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
| `src/env.ts` | Export pure `parseEnv(source: Record<string, unknown>): AppEnv`, `AppEnv` type, and `resolvePostHogProjectToken`. Export lazy `getProcessEnv()` (Node-only fallback for `src/http.ts` and unit tests; **never** called at module import time in Workers!). |
| `src/runtime-config.ts` *(new)* | **Shared runtime factory** extracted from `src/http.ts:90-202` (`buildHttpAppConfig(appEnv, runtimeHooks)`). Centralizes `MCP_SERVER_URL`, `MCP_OAUTH_ISSUER_URL`, `MCP_OAUTH_AUDIENCE`, `MCP_OAUTH_LEGACY_AUDIENCE`, `MCP_DIRECTORY_PROFILES`, `MCP_ALLOWED_HOSTS`, `MCP_ALLOWED_ORIGINS`, and `PostHogMcpAnalyticsClient` creation so Node and Cloudflare Workers run identical validation with zero drift. |
| `src/utils/tool-context.ts` | Thread `runtimeEnv: RuntimeApiConfig` (`presscartApiUrl`, `presscartAppUrl`, `presscartApiTimeoutMs`, `mcpInternalAuthToken`) into `ServerOptions`. Default `runtimeEnv` lazily to `getProcessEnv()` only when omitted in unit tests. Read `extra?.http?.authInfo ?? extra?.authInfo`. |
| `src/utils/article-urls.ts`, `src/tools/orders.ts:507`, `src/tools/agreements.ts:210,310` | Thread `{ presscartAppUrl, presscartApiUrl }` from `ServerOptions.runtimeEnv` into `getPresscartAppUrl(runtimeEnv)`, `buildPublisherArticlePageUrl`, `buildCampaignArticlePageUrl`, checkout link builders (`orders.ts`), and onboarding/agreement URL builders (`agreements.ts`) so **zero** link builders rely on module-global `process.env` in Workers! |
| `src/utils/network.ts` | Replace `node:net` `isIP` with pure-JS RFC-compliant `isIpv4(value)` & `isIpv6(value)` helpers. |
| `src/utils/base64.ts` *(new)* | Pure-JS `decodeStrictBase64(value): Uint8Array`, `encodeBase64(bytes): string`, `utf8ByteLength(value): number` (`TextEncoder`), and `concatBytes(chunks, totalLength): Uint8Array`, replacing `node:buffer` and implicit global `Buffer` in `src/utils/file-upload.ts`, `src/oauth-router.ts`, and `src/oauth-protocol.ts`. |
| `src/utils/crypto.ts` *(new)* | Web Crypto `sha256Base64Url(input)`, `sha256Hex(input)`, and fixed-length XOR `constantTimeEqual(a, b)` replacing `node:crypto` in `src/http-app.ts` and `src/server-card.ts`. |
| `src/analytics.ts` | Guard `.unref?.()` (safe in Workers where `setTimeout` returns a number); read `extra?.http?.authInfo ?? extra?.authInfo`; support `edgeMode?: boolean` (`flushAt: 1, flushInterval: 0` on Workers so zero background timers leak); sanitize/drop `$mcp_input_requests` and `$mcp_input_responses` in `sanitizeAnalyticsEvent`. |

---

### 3.3 Stateless Dual-Era HTTP Layer (Hono + `createMcpHandler`)

Replace `src/http-app.ts`, `src/http-route-errors.ts`, `src/oauth-http.ts`, `src/oauth-router.ts`, and `src/server-card.ts` with Web-Standard Hono handlers so the exact same `HttpApp` (`app.fetch(request)`) runs natively on Cloudflare Workers AND on Node.js via `@hono/node-server`.

#### Single Undecoded Path Classifier (`src/http-path.ts` *(new)*) & Public Ingress Contract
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
- **Public Cloudflare Ingress Enforcement (Critical Edge Note):**
  - Cloudflare's default **URL Normalization** (`normalize_incoming_urls` = `cloudflare`) decodes unreserved percent-encoded ASCII characters (e.g., `%6f` → `o` in `/mcp/open%61i`), collapses repeated slashes (`//mcp/openai`, `/mcp//openai`), and resolves dot segments (`/mcp/./openai`, `/mcp/x/../openai`) **before** `request.url` reaches the Worker, so Miniflare tests alone cannot prove rejection of normalized aliases on `mcp.presscart.com`.
  - Therefore, exact-path enforcement MUST be active at the public edge **before** switching live traffic in Stage 1:
    1. **Pre-cutover Cloudflare zone WAF Custom Rule on `mcp.presscart.com`:** Since `mcp.presscart.com` has zero legitimate percent-encoded or dot-segment URL paths, enable and verify a zone WAF Custom Rule covering **all** paths on `mcp.presscart.com` (bare `/mcp`, `/mcp/*`, `/oauth/*`, and `/.well-known/*`) matching `(http.host eq "mcp.presscart.com" and raw.http.request.uri.path ne http.request.uri.path)` **before** deploying Stage 1. Verify an **unambiguous** Cloudflare WAF block (never merely "any `404`", which could originate from the Worker): with default WAF `Block`, verify HTTP **`403`** AND confirm the rule fired in Cloudflare Dashboard **Security → Events**; if using a Custom Block Response (`404` on an eligible plan), configure a distinct custom header or response body marker AND confirm the rule match in **Security → Events** before cutover.
    2. **Disable `workers_dev` in Stage 1 (`"workers_dev": false` in `wrangler.jsonc`):** `workers.dev` bypasses the `presscart.com` zone WAF ruleset, so Stage 1 disables `"workers_dev": false` (and drops `presscart-mcp.edgar-e6b.workers.dev` from `MCP_ALLOWED_HOSTS`) so all production traffic enters solely through `mcp.presscart.com` under the verified WAF rule.
  - Test percent-encoded segments, repeated slashes, and dot segments across bare `/mcp` (`/%6dcp`, `//mcp`, `/mcp/.`, `/x/../mcp`), `/oauth/*` (`/oauth/tok%65n`, `/oauth//register`), `/mcp/openai` (`/mcp/open%61i`, `//mcp/openai`, `/mcp//openai`, `/mcp/./openai`, `/mcp/x/../openai`, `/mcp%2fopenai`), and `/.well-known/*` (`/.well-known/oauth-protected-resource/mcp/open%61i`, `/.well-known/oauth-protected-resource/%6dcp`) in Node, `workerd` (Miniflare), and live pre-/post-deploy `curl --path-as-is` checks against `mcp.presscart.com`!

#### Route Table & Exact Middleware Order
1. **Global Host Header Validation:** Runs on ALL routes using strict `parseHostHeader` / `allowedHosts` → `403` JSON-RPC `-32000`.
2. **OAuth Discovery & Translator Routes** (`src/oauth-router.ts`, mounted when `oauth` enabled):
   - **Translator-disabled gating preserved (`src/oauth-router.ts:196`):** When `translatorEnabled: false`, ONLY protected-resource metadata routes are registered; `/oauth/*`, `/.well-known/oauth-authorization-server*`, and `/.well-known/openid-configuration*` return `404`.
   - **Route-scoped OAuth CORS (never wildcard `/.well-known/*`):**
     - Attached ONLY to explicitly classified, registered OAuth discovery routes (`GET`, `HEAD`, `OPTIONS`): `Access-Control-Allow-Origin: *`, `Access-Control-Allow-Methods: GET, HEAD, OPTIONS`, `Access-Control-Allow-Headers: content-type, accept`, `Cache-Control: public, max-age=300` (`OPTIONS` → `204`). Unregistered/invalid directory aliases get `404` with zero CORS headers, and Server Card / OpenAI challenge routes keep their own distinct headers!
     - Attached ONLY to `/oauth/register` and `/oauth/token` (`POST`, `OPTIONS`, when `translatorEnabled`): `Access-Control-Allow-Origin: *`, `Access-Control-Allow-Methods: POST, OPTIONS`, `Access-Control-Allow-Headers: authorization, content-type`, `Access-Control-Expose-Headers: WWW-Authenticate, Retry-After`, `Access-Control-Max-Age: 86400` (`OPTIONS` → `204`). `/oauth/authorize` stays a top-level browser redirect (no XHR CORS).
   - **Transport security & peer verification:**
     - Workers runtime: trust `new URL(request.url).protocol === 'https:'` (Cloudflare edge TLS); allow loopback `http:` ONLY for local `wrangler dev` when hostname is loopback (`localhost`, `127.0.0.1`, `[::1]`) and never trust client-supplied `x-forwarded-proto`.
     - Node runtime (`@hono/node-server`): determine loopback strictly from the real socket peer (`remoteAddress`), and accept `x-forwarded-proto: https` ONLY when `trustProxy` is enabled AND the request arrives via a trusted proxy peer.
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
     - `/.well-known/mcp/server-card.json` (Presscart compatibility alias serving the identical card; SEP-2127 also notes `/.well-known/ai-catalog.json` for domain discovery).
   - `GET`, `HEAD`, `OPTIONS` with `Access-Control-Allow-Origin: *`, `Access-Control-Allow-Methods: GET, HEAD, OPTIONS`, `Access-Control-Allow-Headers: Content-Type, If-None-Match`, `Access-Control-Expose-Headers: ETag`, `Cache-Control: public, max-age=3600`, Web Crypto SHA-256 strong `ETag` (cached per card URL), weak-ETag-aware `If-None-Match` → `304`, `Content-Type: application/mcp-server-card+json`, and `supportedProtocolVersions: [...SUPPORTED_PROTOCOL_VERSIONS]` (including `2026-07-28`).
4. **Health & OpenAI Domain Challenge:**
   - `GET /health` → `200 { ok: true }` (subject to Host validation).
   - `GET`/`HEAD /.well-known/openai-apps-challenge` (when configured): literal exact-path, `text/plain`, `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`; other methods → `405` with `Allow: GET, HEAD`.
5. **MCP Endpoints (`/mcp`, `/mcp/openai`, `/mcp/claude-directory`):**
   - **Browser CORS & Origin contract (preserved identically to `src/http-app.ts:702-768`):**
     - Disallowed `Origin` → `403` JSON-RPC `-32000 Invalid Origin header`.
     - When an allowed `Origin` is present, attach on **EVERY** MCP response (`200`, SSE, `400`, `401`, `405`, `413`, `500`, and `204` preflight):
       - `Access-Control-Allow-Origin: <exact origin>`
       - `Access-Control-Expose-Headers: mcp-protocol-version, mcp-session-id, www-authenticate`
       - `Vary: Origin, Access-Control-Request-Method, Access-Control-Request-Headers`
     - `OPTIONS` preflight allows MCP 2.0 headers (`mcp-method`, `mcp-name`, `mcp-protocol-version`, `mcp-session-id`, `last-event-id`, `accept`, `authorization`, `content-type`, plus `x-presscart-api-token` only when OAuth is off) with `Access-Control-Allow-Methods: GET, POST, DELETE, OPTIONS` and `Access-Control-Max-Age: 86400`.
   - **Authentication & method dispatch order:**
     - `POST`, `GET`, `DELETE` on a matched MCP path:
       - If `MCP_OAUTH_ENABLED=true`: reject `X-Presscart-API-Token` (`400`), then run route-specific `verifyBearerToken` / `bearerAuthChallengeResponse` (using `OAuthError(OAuthErrorCode.InvalidToken, ...)` from `SupabaseOAuthVerifier`) **before** dispatching to `createMcpHandler`. This guarantees unauthenticated `GET`/`DELETE` probes receive route-specific `401 WWW-Authenticate: Bearer ... resource_metadata="..."`, while authenticated `GET`/`DELETE` receive `createMcpHandler`'s stateless `405`.
       - If `MCP_OAUTH_ENABLED=false`: reject `Authorization` (`400`); if `X-Presscart-API-Token` is present, verify via `GET /auth/token` (60s bounded SHA-256 cache) and pass `authInfo` to `createMcpHandler`.
     - For `POST`: stream-read body with strict 100 KB byte cap (`413` JSON-RPC `-32000` with Presscart dashboard upload guidance; invalid JSON → `400` JSON-RPC `-32700`), then pass `{ authInfo, parsedBody }` to `createMcpHandler.fetch(forwardRequest, { authInfo, parsedBody })`.
     - Other methods (`PUT`, `PATCH`, etc.) on matched MCP paths → `405` JSON-RPC `-32000 Method not allowed`.
   - **Bodyless replacement `Request` & legacy PostHog session correlation:**
     - Never construct `new Request(request, { headers })` after consuming `request.body` (throws `TypeError` on Node). Always construct the bodyless forward request explicitly:
       ```ts
       const forwardRequest = new Request(request.url, {
         method: request.method,
         headers: forwardHeaders,
         signal: request.signal,
       });
       ```
       (Preserving URL, method, headers, and `AbortSignal` while `parsedBody` supplies the already-parsed JSON to `createMcpHandler.fetch(forwardRequest, { authInfo, parsedBody })`!)
     - On canonical `/mcp` ONLY (when `analytics` is enabled, NEVER on directory routes or `2026-07-28` modern requests): inspect `parsedBody` — if it is a 2025-era `initialize` request (no `_meta['io.modelcontextprotocol/protocolVersion']`, no `mcp-method` header, and no inbound `mcp-session-id` header), mint a stateless PostHog session token using `@posthog/mcp`'s `encodeSessionId` + `newSessionId`, set `mcp-session-id` on `forwardHeaders`, and copy `Mcp-Session-Id` onto the `200` response (alongside the MCP CORS exposed headers above). Verify via tests that modern `2026-07-28` and directory responses carry NO synthetic `Mcp-Session-Id`.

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
- Add concise canonical `/mcp` server `instructions` referencing the `presscart` Skills catalog, role-scoped tools, in-app publisher editorial boundaries, and order confirmation rules (including explicit guidance on `409 idempotency_key_in_flight` and `422 idempotency_key_reused` in `discover-and-order-placements`).

---

### 3.6 Full `outputSchema` Coverage Across All 86 Canonical Tools

- Add `src/tools/output-schemas.ts` defining reusable **Zod v4 `z.looseObject(...)`** output schemas for all 86 canonical tools.
- **Terminal Result Variant Inventory (Mandatory Before Enabling Output Validation on Writes):**
  - Every `jsonResult(data)` call emits `structuredContent`:
    - Plain object → the object itself (`z.looseObject(...)`)
    - Array → `{ records: [...] }` (`z.looseObject({ records: z.array(z.unknown()) })`)
    - Empty / `204` / `null` / scalar → `{ value: ... }` (`z.looseObject({ value: z.unknown() })`)
  - Every tool's `outputSchema` MUST accept ALL its real terminal branches (so `McpServer.validateToolOutput()` NEVER throws after a backend write already committed!):
    - `create_order`: `z.union([orderCheckoutOutputSchema, orderPendingApprovalOutputSchema])` (both `z.looseObject`, covering paid/unpaid checkout and `202 PENDING_APPROVAL`).
    - Write/delete/archive tools that may receive empty/scalar (`{ value }`) or entity API responses (`delete_file`, `delete_attachment`, `archive_folder`, `archive_comment`, `delete_outlet_channel`, `mark_comment_mentions_read`, `submit_article`, `replace_article_file`, etc.): `mutationResultOutputSchema = z.looseObject({})` (accepts both object entities and `{ value: ... }` scalar/empty responses cleanly!).
    - Paginated list tools: `paginatedListOutputSchema = z.looseObject({ records: z.array(z.unknown()).optional(), total_records: z.number().nullish(), page: z.number().nullish(), next_page: z.number().nullish() })`.
    - Array-returning tools: `recordsListOutputSchema = z.looseObject({ records: z.array(z.unknown()) })`.
    - Detailed existing schemas (`get_user`, `add_order_items_to_campaign`) preserved as `z.looseObject(...)`.
- **Verification Gate:** Unit test asserting 86/86 canonical tools + 10/10 directory tools declare `outputSchema`, PLUS real end-to-end `McpServer` `tools/call` tests exercising `validateToolOutput()` across both `2026-07-28` and `2025-11-25` eras for normal responses, `PENDING_APPROVAL`, array `{ records }`, and empty/scalar `{ value }`!

---

### 3.7 PostHog Exchange-Completion Delivery, MRTR Sanitization & Native Cloudflare Worker Cutover

#### PostHog Capture-Completion Flushing & Redaction (No Cancel or WeakRef Race!)
1. **Per-request strong-handle, capture-aware flushing (solving SSE cancel, async capture, and overlapping requests):**
   - `@posthog/mcp` auto-capture starts asynchronous `captureEvent(...)` work (queued on that server's `McpEventSink`, drained by `handle.flush()`) while discarding the inner promise (`capture.ts:18`, `sink.ts:130`). Meanwhile, a streaming SSE response can be cancelled by the client **while** an upstream `PresscartApiClient` fetch is still settling, and relying on `WeakRef` server discovery in `analytics.flush()` (`src/analytics.ts:135`) flushes unrelated live servers or risks missing a freshly-discarded handle.
   - **Design:**
     - Create a lightweight per-request **exchange completion barrier** (`createRequestCompletionTracker()`):
       - Hold a **strong reference** to the current request's `McpAnalytics` handle returned by `instrumentPresscartMcpServer(server, analytics, ...)` directly inside the per-request exchange scope (never relying on `WeakRef` discovery for per-request Workers flushing!).
       - Wrap the per-request `McpServer`'s instrumented request handlers (outer wrapper installed AFTER `instrumentPresscartMcpServer`!) so every dispatched `tools/call`, `tools/list`, `initialize`, `resources/list`, `resources/read` registers its outer settlement promise (`handlerDone`) — resolving in `finally` **after** `@posthog/mcp`'s wrapper returns (including error/aborted outcomes).
       - When `response` is an SSE stream (`text/event-stream`), ALSO track `streamDone` via a pass-through `TransformStream` that resolves on close/cancel/error.
       - Schedule `ctx.waitUntil(Promise.allSettled([streamDone, ...handlerPromises]).then(() => requestHandle.flush()).then(() => analytics.posthog.flush()).catch(...))` — draining the current request's pending `McpEventSink` captures and flushing PostHog strictly after its handlers settle, without waiting on unrelated overlapping requests!
   - **Required `workerd` telemetry tests (using production `compatibility_date` & `compatibility_flags`):**
     - Delayed tool call (50–100ms) over SSE → assert PostHog receives the `$mcp_tool_call` event.
     - Actual HTTP client disconnect (`AbortController.abort()`) BEFORE an upstream Presscart API call finishes (exercising `enable_request_signal` + response-stream cancellation under production `compatibility_date: "2026-10-22"` and `compatibility_flags: ["nodejs_als", "enable_request_signal"]`) → assert PostHog receives the settled/aborted `$mcp_tool_call` telemetry event cleanly with zero unhandled rejections.
     - Overlapping requests (Request A starts a slow 100ms tool call while Request B completes in 5ms) → assert Request B delivers its telemetry promptly while Request A is still running, and Request A delivers its telemetry upon completion.
2. **Forward-Compatible MRTR Telemetry Redaction (`src/analytics.ts`):**
   - Update `sanitizeAnalyticsEvent` to sanitize `@posthog/mcp`'s `$mcp_input_requests` and `$mcp_input_responses` properties:
     - On directory profiles (`profile !== 'legacy'`): `delete properties.$mcp_input_requests; delete properties.$mcp_input_responses;`.
     - On canonical `/mcp`: sanitize both through `sanitizeAnalyticsPayload(..., { parseJsonStrings: true })` (stripping sensitive keys, Google Doc URLs, Stripe checkout links, emails, notes, `content_base64`).
   - Also delete `$mcp_input_requests` and `$mcp_input_responses` in the fail-closed `catch` block.

#### Two-Stage Cloudflare Workers Cutover & Rollback Runbook (Verified Commands)
Because Cloudflare **blocks `wrangler rollback` across a Durable Object lifecycle change** (including declarative `exports` `"state": "deleted"` tombstones), Slice 3 explicitly separates **traffic cutover** from **Durable Object retirement**:

- **Stage 1 (THIS PR — Zero-Downtime, Reversible Traffic Cutover):**
  - `cloudflare/worker.ts`:
    - `default.fetch(request, env, ctx)` serves **100% of live traffic natively** via the stateless Hono + `createMcpHandler` app (cached per isolate keyed by env fingerprint so JWKS, verified token cache, `SkillCatalog`, and `staticToolsListCache` stay warm across requests).
    - Keeps a harmless no-op `scheduled() {}` handler during Stage 1 while Cloudflare propagates cron removal (up to 15 minutes).
    - Exports an inert `export class McpContainer extends DurableObject<Env> {}` stub (never invoked by live traffic) so there is **ZERO Durable Object lifecycle change** in Stage 1.
    - Retains `cloudflare/forwarding.ts`, `cloudflare/readiness.ts`, and their existing unit/PBT tests untouched until Stage 2 retirement (preserving rollback parity and keeping `historical-bugs-directory-oauth.pbt.test.ts` green).
  - `wrangler.jsonc`:
    - Keeps `"compatibility_date": "2026-10-22"` and adds **`"compatibility_flags": ["nodejs_als", "enable_request_signal"]`** (`nodejs_als` for `@posthog/mcp` `AsyncLocalStorage` scoping; `enable_request_signal` so incoming `Request.signal` disconnect events fire reliably at `2026-10-22`, since Cloudflare only enables it by default starting `2026-11-17`).
    - Sets **`"workers_dev": false`** (and removes `presscart-mcp.edgar-e6b.workers.dev` from `MCP_ALLOWED_HOSTS`) so all production traffic flows exclusively through `mcp.presscart.com` behind the verified zone WAF rule.
    - Adds the 3 OAuth `"ratelimits"` bindings (`OAUTH_AUTHORIZE_LIMITER`, `OAUTH_REGISTER_LIMITER`, `OAUTH_TOKEN_LIMITER` with distinct `namespace_id`s `"3101"`, `"3102"`, `"3103"`).
    - Sets **`"triggers": { "crons": [] }`** explicitly (omitting `"triggers"` does NOT remove an already-deployed Cloudflare Cron Trigger!).
    - Removes `"containers"` (stops Docker builds on deploy).
    - Temporarily retains `"durable_objects": { "bindings": [{ "name": "MCP_CONTAINER", "class_name": "McpContainer" }] }` and `"exports": { "McpContainer": { "type": "durable-object", "storage": "sqlite" } }` (zero DO lifecycle boundary crossed!).
  - **Stage 1 Cutover Verification & Rollback Rehearsal (documented in README & PR):**
    1. **Pre-cutover edge gate:** Enable and verify the Cloudflare zone WAF Custom Rule `(http.host eq "mcp.presscart.com" and raw.http.request.uri.path ne http.request.uri.path)` BEFORE deploying Stage 1, confirming via `curl --path-as-is` that bare `/mcp` aliases (`/%6dcp`, `//mcp`, `/mcp/.`, `/x/../mcp`), `/oauth/*` aliases (`/oauth/tok%65n`, `/oauth//register`), `/mcp/openai` aliases (`/mcp/open%61i`, `//mcp/openai`, `/mcp//openai`, `/mcp/./openai`, `/mcp/x/../openai`), and `/.well-known/*` aliases (`/.well-known/oauth-protected-resource/mcp/open%61i`, `/.well-known/oauth-protected-resource/%6dcp`) receive an unambiguous WAF block (`403` for default `Block`, or `404` with a distinct custom marker header/body) AND confirming the rule fired in Cloudflare Dashboard **Security → Events** before cutover.
    2. **Deploy Stage 1:** Run `npx -y wrangler@4.163.0 deploy --message "vX.Y.Z (<sha>) native workers mcp-2.0"` and verify `/health`, `/mcp/server-card`, `/.well-known/mcp/server-card.json`, OAuth discovery + CORS, public-ingress alias rejections on `mcp.presscart.com`, `workers.dev` disabled, and live MCP `2026-07-28` + `2025-11-25` calls.
    3. **Rollback path:** Because no DO lifecycle change occurred and the Container application is not yet deleted, `npx -y wrangler@4.163.0 rollback` restores the previous Container-forwarding Worker version. If rollback is invoked: (a) verify the rolled-back Worker forwards a live `/health` and MCP request through the retained Container application, and (b) verify/restore the `*/30 * * * *` cron trigger in Cloudflare Dashboard (or redeploy the prior git tag containing `"triggers": { "crons": ["*/30 * * * *"] }`).
    4. *(Blue-Green Alternative also documented in README: deploy to a new Worker and flip the `mcp.presscart.com` custom domain reversibly in Cloudflare Dashboard.)*
- **Stage 2 (Follow-Up Retirement PR After Stage 1 Bake Window Is Verified Live):**
  1. Remove `cloudflare/forwarding.ts`, `cloudflare/readiness.ts`, their tests, the no-op `scheduled()` handler, `"triggers"`, the inert `McpContainer` class export, and `durable_objects.bindings`.
  2. Set the declarative deletion tombstone **without `"storage"`**:
     ```jsonc
     "exports": { "McpContainer": { "type": "durable-object", "state": "deleted" } }
     ```
     and deploy (`npx wrangler deploy`) to drop the DO SQLite namespace.
  3. Delete the orphaned Container application to stop Container billing: `npx wrangler containers list` → `npx wrangler containers delete <container-app-id>`.
  4. On the subsequent deploy, remove `"exports"` from `wrangler.jsonc`.

#### Verification & `workerd` Release Gate
1. `npm run check`: typechecks `tsconfig.json`, `cloudflare/tsconfig.json`, and `cloudflare/tsconfig.test.json` (updated to include `cloudflare/worker.ts` & `cloudflare/worker.test.ts`).
2. `npm test`: full `node:test` + `fast-check` PBT suite across `src/**/*.test.ts` and `cloudflare/**/*.test.ts`.
3. **Real `workerd` smoke test gate (`npm run test:worker`, also run in CI `.github/workflows/release.yml`):** bundles `cloudflare/worker.ts` (using `esbuild` targeting `workerd` export conditions so `@modelcontextprotocol/server`'s `shimsWorkerd.mjs` / `CfWorkerJsonSchemaValidator` and `posthog-node`'s `index.edge.mjs` actually run!) and executes it inside **Miniflare (`workerd`) configured with the exact `compatibility_date` (`"2026-10-22"`) and `compatibility_flags` (`["nodejs_als", "enable_request_signal"]`) parsed from `wrangler.jsonc`**, verifying:
   - `/health`, `/mcp/server-card`, `/.well-known/mcp/server-card.json`
   - OAuth discovery + CORS + duplicate form-field rejection + Workers `ratelimits` `429` (`Retry-After: 60`)
   - Percent-encoded, double-slash, and dot-segment directory rejection (`/mcp/open%61i`, `//mcp/openai`, `/mcp/./openai` → `404`)
   - MCP `2026-07-28` (`server/discover`, role-filtered `tools/list`, Skills over MCP, real `outputSchema` validation)
   - MCP `2025-11-25` (`legacy: 'stateless'` `initialize` → `tools/list` → `tools/call`)
   - Delayed tool call, real HTTP client disconnect (`AbortController.abort()`) before upstream completion, and overlapping concurrent requests PostHog capture + strong-handle flush delivery inside `workerd`!
4. `npm run build` (`tsc -p tsconfig.build.json`) + `npx -y wrangler@4.163.0 deploy --dry-run --outdir /tmp/presscart-mcp-dry`.

---

## 4. Phased Implementation Plan (Single PR, Clean Conventional Commits)

1. **Phase 1 — Dependencies, Zod v4 & Web-Standard Core:**
   - Upgrade `@modelcontextprotocol/server@2.4.0`, `@modelcontextprotocol/core@2.4.0`, `hono`, `@hono/node-server`, `zod@^4.2.0` (drop `express`, `@types/express`, `@modelcontextprotocol/sdk`); add `miniflare` & `esbuild` devDependencies for `workerd` testing.
   - Add `src/utils/base64.ts`, `src/utils/crypto.ts`, pure-JS `src/utils/network.ts`, `src/runtime-config.ts`; refactor `src/env.ts`, `src/utils/tool-context.ts`, `src/utils/article-urls.ts` (+ `orders.ts` & `agreements.ts` app-URL threading), `src/utils/file-upload.ts`, `src/supabase-oauth.ts`, `src/analytics.ts` (including `$mcp_input_requests`/`$mcp_input_responses` sanitization); apply all Zod v4 fixes.
2. **Phase 2 — Hono HTTP Layer, Exact Path Classifier, OAuth CORS/Rate-Limiting & Server Card:**
   - Add `src/http-path.ts` (single undecoded path classifier).
   - Port `src/server-card.ts`, `src/oauth-router.ts` (duplicate-field check, Workers rate-limit contract, scoped CORS), `src/oauth-http.ts`, `src/http-app.ts` (`createMcpHandler` stateless dual-era, capture-aware exchange completion flush hook, bodyless replacement `Request` for legacy PostHog session header, full MCP CORS headers), `src/http-route-errors.ts`, and `src/http.ts` (`@hono/node-server`).
3. **Phase 3 — Role-Filtered `tools/list`, Skills Over MCP & Full `outputSchema`:**
   - Add `src/skills/index.ts` (6 persona-scoped in-memory `SKILL.md` playbooks).
   - Add `src/tools/output-schemas.ts` covering all 86 canonical tools and every terminal result branch, verified via real `McpServer` round-trips in both eras.
   - Update `src/server.ts` (`has_publisher_team` filtering, `cacheHints`, variant-keyed `staticToolsListCache`, canonical `/mcp` instructions, Skills attachment).
4. **Phase 4 — Stage 1 Native Cloudflare Worker, `workerd` Smoke Suite & Docs:**
   - Update `cloudflare/worker.ts` (native stateless `fetch` + no-op `scheduled` + inert `McpContainer` stub for Stage 1 rollback safety), `cloudflare/env.d.ts`, `cloudflare/tsconfig.json`, `cloudflare/tsconfig.test.json`, `wrangler.jsonc` (`compatibility_flags: ["nodejs_als", "enable_request_signal"]`, `workers_dev: false`, `ratelimits`, `triggers.crons: []`, remove `containers`, retain Stage 1 `exports.McpContainer`), and `.github/workflows/release.yml` (add `npm run test:worker`).
   - Add real `workerd` Miniflare smoke test (`cloudflare/worker.workerd.test.ts` + `npm run test:worker`) and update `.codex/rules/stack.md`, `.claude/rules/stack.md`, `README.md`, and `.env.example`.
5. **Phase 5 — Verification & Review Gate:**
   - Run `npm run check`, `npm test`, `npm run test:worker`, `npm run build`, and `wrangler deploy --dry-run`.
   - Run Codex (`gpt-6.2-sol`, high reasoning, read-only) until **APPROVE** + 4 diff-scoped pre-PR reviewers, then open PR against `staging` (do not merge without explicit user instruction).
