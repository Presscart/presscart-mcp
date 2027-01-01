# Presscart MCP

[![Indexed on TensorBlock MCP Index](https://mcp-index.tensorblock.co/v1/servers/github-presscart-presscart-mcp-7eff79c6/badge.svg)](https://www.tensorblock.co/mcp/servers/github-presscart-presscart-mcp-7eff79c6)

The official [Model Context Protocol](https://modelcontextprotocol.io) server for [Presscart](https://www.presscart.com), a marketplace for disclosed paid editorial placements across 1,700+ publications. It lets AI assistants and agents browse the outlet catalog, manage campaigns and orders, and track article status through the [Presscart API](https://docs.presscart.com).

Hosted endpoint: `https://mcp.presscart.com/mcp` — see [Client Setup](#client-setup) for connecting from Claude, Cursor, VS Code, ChatGPT, and other MCP clients. A Presscart account is required.

Built as a standalone stateless MCP 2.0 server for the Presscart reseller and publisher workflows using `@modelcontextprotocol/server`, Hono, and Zod v4 to run natively on Cloudflare Workers (`workerd`) and locally on Node.js ≥ 22 (`@hono/node-server`).

## Protocol & Capabilities

- **Dual-era stateless Streamable HTTP:** Serves **MCP `2026-07-28`** (`server/discover`, `Mcp-Method`/`Mcp-Name`, `cacheHints`) alongside **`2025-11-25`** (`legacy: 'stateless'`) through `createMcpHandler`.
- **Role-filtered `tools/list` (`has_publisher_team`):** Uses the OAuth JWT `has_publisher_team` claim as a tool catalog selector on `/mcp`: buyer-only accounts (`has_publisher_team: false`) receive **72 tools** (omitting 25 strictly publisher-only catalog/fulfillment tools), while publisher/dual-role accounts (`true` or unset) receive all **97 canonical tools** with private per-user `cacheHints`. Team-level authorization remains enforced in the Presscart API on every tool call.
- **Skills over MCP (SEP-2640):** Canonical `/mcp` exposes in-memory `SKILL.md` workflow playbooks via `@modelcontextprotocol/server/ext/skills` (`skills/list`, `skills/get`, `resources/read`): **4 client skills** in buyer-only mode (`discover-and-order-placements`, `manage-campaigns-and-articles`, `check-order-status`, `report-campaign-progress`) and **6 skills** in full mode (adding `manage-publisher-catalog` and `track-publisher-fulfillment-and-earnings`). Directory routes (`/mcp/openai`, `/mcp/claude-directory`) never attach Skills.
- **Structured `outputSchema` coverage:** All **97 canonical tools** declare Zod v4 `z.looseObject(...)` output schemas covering every terminal response branch (including checkout, order quote, `202 PENDING_APPROVAL`, `{ records }`, and `{ value }`). All **10 directory tools** declare strict `z.strictObject(...)` output schemas.
- **Discovery & OAuth 2.1 hardening:**
  - Public MCP Server Card (`application/mcp-server-card+json`) served at both `/mcp/server-card` (SEP-2127) and `/.well-known/mcp/server-card.json` (Presscart compatibility alias) with strong SHA-256 `ETag`, weak-ETag-aware `If-None-Match` → `304`, and `supportedProtocolVersions` including `2026-07-28`.
  - Route-scoped OAuth CORS on registered OAuth discovery (`/.well-known/oauth-protected-resource*`, `/.well-known/oauth-authorization-server*`, `/.well-known/openid-configuration*`) and translator (`/oauth/register`, `/oauth/token`) endpoints, backed by independent Cloudflare Workers `ratelimits` bindings.

Hosted HTTP mode supports two auth models:
- **MCP OAuth mode (`MCP_OAUTH_ENABLED=true`, production):** Supabase Auth issues the OAuth token, and clients connect with `Authorization: Bearer <oauth_access_token>`.
- **Direct API-token mode (`MCP_OAUTH_ENABLED=false`, local/self-hosted only):** The caller provides a Presscart API token via `X-Presscart-API-Token` on **every** authenticated MCP request.

### Stateless HTTP Compatibility Contract

Because the MCP runtime is strictly stateless (no server-side session map):

1. **Direct API-token mode (`MCP_OAUTH_ENABLED=false`):** Clients **MUST** send `X-Presscart-API-Token: <presscart_api_token>` on **every** authenticated MCP request (`initialize`, `tools/list`, `tools/call`, etc.). Passing only `Mcp-Session-Id` without `X-Presscart-API-Token` is no longer supported; tool calls missing the header return an actionable error instructing the caller to send `X-Presscart-API-Token` on every request. Production OAuth clients (`MCP_OAUTH_ENABLED=true`) are unaffected because every request carries `Authorization: Bearer <jwt>`.
2. **Standalone `GET` and `DELETE` on `/mcp*`:**
   - When `MCP_OAUTH_ENABLED=true`, unauthenticated `GET` and `DELETE` requests run the route's OAuth bearer guard **first**, preserving the route-specific `401` + `WWW-Authenticate: Bearer ... resource_metadata="..."` RFC 9728 discovery challenge.
   - Once authenticated (or when `MCP_OAUTH_ENABLED=false`), `GET` and `DELETE` return `405 Method Not Allowed` because stateless MCP has no standalone SSE stream or stateful session teardown.

## Environment

Required:

```bash
export PRESSCART_API_URL="https://api.presscart.com"
```

Optional app link and timeout settings:

```bash
export PRESSCART_APP_URL="https://app.presscart.com"
export PRESSCART_API_TIMEOUT_MS="15000"
```

Optional hosted mode settings:

```bash
export MCP_HOST="0.0.0.0"
export MCP_PORT="8787"
export MCP_SERVER_URL="https://mcp.presscart.com/mcp"
# Node.js reverse-proxy trust policy (default "false"): "false", "0", "loopback", "private", or comma-separated proxy IPs
export MCP_TRUST_PROXY="false"
# Retained for backward-compatible env parsing only (no-op in stateless mode):
export MCP_SESSION_IDLE_TTL_MS="43200000"
```

Optional host/origin overrides for reverse proxies or multiple domains:

```bash
export MCP_ALLOWED_HOSTS="mcp.presscart.com"
export MCP_ALLOWED_ORIGINS="https://mcp.presscart.com,https://claude.ai,https://claude.com"
```

When `MCP_ALLOWED_ORIGINS` is not set, hosted mode allows the configured MCP server origin plus Claude's remote connector origins (`https://claude.ai`, `https://claude.com`).

When running the Node.js launcher (`src/http.ts`) behind a reverse proxy, set `MCP_TRUST_PROXY` explicitly:
- `false` or `0` *(default)*: never trusts `X-Forwarded-For` or `X-Forwarded-Proto`; uses the real socket peer (`remoteAddress`) and TLS socket status (`encrypted`) only (direct loopback sockets are treated as secure for local development).
- `loopback`: trusts forwarding headers only when the real socket peer is a loopback IP (`127.0.0.0/8`, `::1`, or IPv4-mapped `::ffff:127.0.0.1`).
- `private`: trusts forwarding headers only from loopback, RFC1918 (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`), link-local (`169.254.0.0/16`, `fe80::/10`), and ULA (`fc00::/7`) peers.
- Comma-separated IP allowlist (for example `10.0.0.10, 192.0.2.5`): trusts forwarding headers only from those exact normalized proxy IPs (IPv4-mapped IPv6 addresses like `::ffff:10.0.0.10` match their IPv4 equivalent).
- When a peer is trusted, only the **rightmost** non-empty hop of `X-Forwarded-For` and `X-Forwarded-Proto` is honored so client-injected prefix values cannot spoof IP or HTTPS. Trusted proxies configured via `MCP_TRUST_PROXY` **MUST** overwrite `X-Forwarded-For` and `X-Forwarded-Proto` or append authoritative rightmost values (never forward client-supplied headers unmodified). Cloudflare Workers ignores `MCP_TRUST_PROXY` and relies solely on edge TLS (`https:`) and `CF-Connecting-IP`.

`MCP_SESSION_IDLE_TTL_MS` is retained in env parsing for backward compatibility with existing configs and is a no-op in the stateless MCP runtime.

Optional OAuth settings:

```bash
export MCP_OAUTH_ENABLED="true"
export MCP_OAUTH_ISSUER_URL="https://<project-ref>.supabase.co/auth/v1"
export MCP_OAUTH_AUDIENCE="https://mcp.presscart.com/mcp"
export MCP_OAUTH_TRANSLATOR_ENABLED="true"
export MCP_OAUTH_LEGACY_AUDIENCE="https://mcp.presscart.com"
export MCP_OAUTH_UPSTREAM_TIMEOUT_MS="10000"
```

Optional directory integration settings:

```bash
export MCP_DIRECTORY_PROFILES="openai,claude-directory"
```

Optional OpenAI plugin domain verification:

```bash
export OPENAI_APPS_CHALLENGE_TOKEN="<challenge_token_from_openai_portal>"
```

Optional PostHog MCP Analytics settings (`POSTHOG_KEY` matches `presscart-app` Cloudflare Workers; `POSTHOG_PROJECT_TOKEN` is also supported as an alias):

```bash
export POSTHOG_KEY="<posthog_project_token>"
export POSTHOG_HOST="https://us.i.posthog.com"
export POSTHOG_MCP_SERVER_BUILD="<git-sha-or-release-tag>"
```

Notes:
- `PRESSCART_API_URL` must point at the app API base that exposes `/teams/*` routes, not a public-api-only base.
- `PRESSCART_APP_URL` controls direct application links returned by tools such as `list_publisher_articles`, `get_order`, and publisher onboarding/agreement tools. Set it per environment so staging MCP links open staging.
- Tools that create orders/campaigns or read profile orders need an explicit `profile_id`. If the profile is unknown, call `list_teams`, then `list_profiles`.
- In MCP OAuth mode, the app's Supabase OAuth Server handles authorization and consent. This MCP runtime validates the issued access token against Supabase JWKS and delegated permissions.
- `MCP_OAUTH_TRANSLATOR_ENABLED` defaults to `false`. When enabled, the MCP origin publishes a standards-based OAuth facade (with route-scoped CORS on discovery, `/oauth/register`, and `/oauth/token`) while Supabase remains responsible for clients, codes, tokens, rotation, signing, and consent. On Cloudflare Workers, enabling both `MCP_OAUTH_ENABLED=true` and `MCP_OAUTH_TRANSLATOR_ENABLED=true` requires the three `ratelimits` bindings (`OAUTH_AUTHORIZE_LIMITER`, `OAUTH_REGISTER_LIMITER`, `OAUTH_TOKEN_LIMITER`) and fails closed if any binding is missing.
- `MCP_OAUTH_ISSUER_URL` must use HTTPS. Loopback HTTP issuers are accepted only for local development.
- `MCP_OAUTH_LEGACY_AUDIENCE` is an optional verifier-only migration value and must equal the configured MCP server origin (for example, `https://mcp.presscart.com`). It cannot duplicate the canonical `/mcp` resource or name another service, and it never changes the protected resource advertised to clients.
- MCP clients store their own refresh tokens, initiate refresh automatically, and replace rotated refresh and access tokens. This server handles refresh requests statelessly and does not store refresh tokens.
- `OPENAI_APPS_CHALLENGE_TOKEN` is the domain-verification token shown in OpenAI's plugin portal. When set, `GET /.well-known/openai-apps-challenge` returns it as `text/plain` with no authentication on the MCP hostname's origin. Surrounding whitespace is trimmed; when unset or blank, the route returns `404`.
- `GET /mcp/server-card` and `GET /.well-known/mcp/server-card.json` both return the MCP Server Card (`application/mcp-server-card+json`) with no authentication: server identity, canonical `MCP_SERVER_URL`, and `supportedProtocolVersions` (including `2026-07-28`), never the tool list. Both send `Access-Control-Allow-Origin: *`, `Cache-Control: public, max-age=3600`, and a strong SHA-256 `ETag` (`304` on a matching `If-None-Match`). `presscart.com`'s `/.well-known/ai-catalog.json` can point at it instead of embedding a copy.

## Plugin Marketplace Install (Claude Code, Cursor, Codex)

Install the official multi-client Presscart plugin bundle (`plugins/presscart/`) to get both the authenticated buying MCP (`https://mcp.presscart.com/mcp`), the keyless public visibility MCP (`https://www.presscart.com/api/public/mcp`), and bundled skills (`audit-brand-visibility`, `close-visibility-gap`):

- **Claude Code:**
  ```bash
  /plugin marketplace add Presscart/presscart-mcp
  /plugin install presscart@presscart
  ```
- **Cursor / Grok Bot:** Add `Presscart/presscart-mcp` as a plugin marketplace (reads `.cursor-plugin/marketplace.json`) and install `presscart`.
- **Codex CLI:**
  ```bash
  codex mcp add presscart --url https://mcp.presscart.com/mcp
  codex mcp add presscart-public --url https://www.presscart.com/api/public/mcp
  ```

## Install & Verify

```bash
cd presscart-mcp
npm install
npm run check         # Typechecks Node (tsconfig.json), Worker (cloudflare/tsconfig.json), and Worker tests
npm test              # Full Node unit, integration, and property-based test suite
npm run test:worker   # Real workerd (Miniflare) smoke gate bundled with esbuild under wrangler.jsonc flags
npm run build         # Builds dist/ for Node.js
```

## Run Locally (Node.js)

Development:

```bash
npm run dev:http
```

Build and run:

```bash
npm run build
npm start
```

## Release

Releases are automated by semantic-release from Conventional Commits.

- `fix:` creates a patch release.
- `feat:` creates a minor release.
- `!` or `BREAKING CHANGE:` creates a major release.
- `docs:`, `test:`, `chore:`, and other non-release commits do not publish a new version by default.

The `Release` workflow runs on pushes to `main` and `staging`. It runs `npm run check`, `npm test`, `npm run test:worker`, and `npm run build`, then semantic-release creates the release tag and publishes the GitHub release.

- `main` publishes stable releases and commits generated release files: `CHANGELOG.md`, `package.json`, `package-lock.json`, and `src/version.ts`.
- `staging` publishes release candidates with the `rc` prerelease channel, but does not commit generated release files. This keeps staging-to-main promotion merges from conflicting on prerelease metadata.

You can dry-run the release locally:

```bash
npm run release:dry-run
npm run release:staging:dry-run
```

## Directory routes

`/mcp` exposes the canonical role-scoped tool catalog (72 tools for buyer-only tokens with `has_publisher_team: false`; 97 tools for publisher/unknown tokens) plus Skills over MCP. The OpenAI and Claude directory integrations connect to separate exact-path URLs whose tool exposure is locked by server configuration:

| Profile | MCP path | Protected-resource metadata |
|---|---|---|
| `openai` | `/mcp/openai` | `/.well-known/oauth-protected-resource/mcp/openai` |
| `claude-directory` | `/mcp/claude-directory` | `/.well-known/oauth-protected-resource/mcp/claude-directory` |

- A route is mounted only when its id is listed in `MCP_DIRECTORY_PROFILES` (comma-separated, default empty). An unknown or duplicate id stops startup. Unlisted profile paths and non-canonical aliases (percent-encoded segments, repeated slashes, dot segments) return `404` (and are blocked at the Cloudflare edge WAF on `mcp.presscart.com`).
- Both profiles expose the same **10 read-only tools**: `get_user`, `list_teams`, `get_team`, `list_profiles`, `list_profile_orders`, `get_order`, `list_campaigns`, `get_campaign`, `list_campaign_articles`, `get_campaign_article_status`. Every other tool is not registered on these routes, and Skills are never attached.
- Directory tools return explicit field allowlists (no prices, payment or checkout fields, emails, writer names, internal document links, or add-ons), advertise strict `z.strictObject` output schemas, and cap `limit` at 25.
- Requests are strictly stateless and verified on every call against the route's isolated OAuth audience (`https://mcp.presscart.com/mcp/<profile>`). A canonical `/mcp` token (or legacy origin token) is rejected on directory routes, and a directory token is rejected on `/mcp`.
- Exposure is not authorization: the Presscart API still authorizes every request.
- With `MCP_OAUTH_ENABLED=false`, directory routes accept per-request `X-Presscart-API-Token` like `/mcp` (use only for local/staging testing).
- Rollback: remove the profile from `MCP_DIRECTORY_PROFILES` and redeploy. `/mcp` is unaffected.

Before submitting to a directory:

1. Verify in staging that Supabase OAuth accepts the forwarded directory `resource` value.
2. Confirm the Presscart API issues tokens from a directory sign-in with that route's exact audience.

## Analytics (PostHog MCP Analytics)

When `POSTHOG_KEY` (or its alias `POSTHOG_PROJECT_TOKEN`) is set, the server instruments MCP exchanges with `@posthog/mcp` and `posthog-node`. Leave both unset to disable analytics completely.

- `POSTHOG_KEY` — PostHog project token (primary secret name matching `presscart-app` Cloudflare Workers; required to enable analytics; keep out of git).
- `POSTHOG_PROJECT_TOKEN` — Supported alias for `POSTHOG_KEY` (used when `POSTHOG_KEY` is unset or blank).
- `POSTHOG_HOST` — Optional PostHog ingest host URL (defaults to `https://us.i.posthog.com`).
- `POSTHOG_MCP_SERVER_BUILD` — Optional build identifier (such as a Git SHA or release tag), recorded as `$mcp_server_build`.

Profile behavior, edge delivery, and redaction:

- Canonical `/mcp` (`mcp_profile: "legacy"`) enables intent capture (`context` -> `$mcp_intent`), model capture (`llm_model` -> `$mcp_llm_model`), and conversation correlation (`conversation_id`), while keeping virtual feedback/missing-tool extensions off (`reportMissing: false`, `collectFeedback: false`).
- Directory routes (`/mcp/openai`, `/mcp/claude-directory`) disable all parameter injection and virtual tools (`context: false`, `captureModel: false`, `enableConversationId: false`, `reportMissing: false`, `collectFeedback: false`), omit `$mcp_response`, `$mcp_error_message`, `$mcp_input_requests`, and `$mcp_input_responses` completely, and never mint a synthetic `Mcp-Session-Id`.
- On Cloudflare Workers (`edgeMode: true`), each instrumented request uses an isolated per-request `PostHog` instance (`flushAt: 1, flushInterval: 0`) flushed inside that request's `ctx.waitUntil(...)` after both the MCP handler and any SSE response stream settle (including aborted/disconnected client requests via `enable_request_signal`).
- Before sending to PostHog, `beforeSend` strips `content_base64`, `google_doc_url` variants, notes, compliance payloads, and sensitive fields (`sanitizeSensitiveFields`) from `$mcp_parameters`, `$mcp_input_requests`, `$mcp_input_responses`, and (on `/mcp`) `$mcp_response`.

On Cloudflare Workers, configure the project token as a Worker secret:

```bash
npx -y wrangler@4.171.0 secret put POSTHOG_KEY
```

## Hosted deployment shape

### MCP OAuth mode

```bash
PRESSCART_API_URL=https://api.presscart.com
MCP_HOST=0.0.0.0
MCP_PORT=8787
MCP_SERVER_URL=https://mcp.presscart.com/mcp
MCP_ALLOWED_HOSTS=mcp.presscart.com
MCP_OAUTH_ENABLED=true
MCP_OAUTH_ISSUER_URL=https://<project-ref>.supabase.co/auth/v1
MCP_OAUTH_AUDIENCE=https://mcp.presscart.com/mcp
MCP_OAUTH_TRANSLATOR_ENABLED=true
MCP_OAUTH_UPSTREAM_TIMEOUT_MS=10000
```

The canonical resource and JWT audience must match `MCP_SERVER_URL`, allowing only a trailing-slash difference. Both public OAuth URLs and the upstream issuer must use HTTPS except for loopback-only local development. `MCP_OAUTH_LEGACY_AUDIENCE` is needed only during an audience migration window, must match the MCP server origin exactly, and should otherwise be unset.

With the translator disabled (`MCP_OAUTH_TRANSLATOR_ENABLED=false`), the server exposes direct-Supabase protected-resource metadata (advertising only the `profile` scope) at:

- `/.well-known/oauth-protected-resource`
- `/.well-known/oauth-protected-resource/mcp`

With the translator enabled (`MCP_OAUTH_TRANSLATOR_ENABLED=true`), those routes advertise `https://mcp.presscart.com` as the authorization server, and the server also exposes:

- `/.well-known/oauth-authorization-server`
- `/.well-known/openid-configuration`
- `/oauth/authorize`
- `/oauth/register`
- `/oauth/token`

### Cloudflare Workers Cutover & Rollback Runbook (Stage 1 / Stage 2)

Production runs as the native stateless `presscart-mcp` Cloudflare Worker (`cloudflare/worker.ts` + `wrangler.jsonc`) with zero Docker build and zero Container cold starts.

Because Cloudflare blocks `wrangler rollback` across a Durable Object lifecycle change (including declarative `"exports"` `"state": "deleted"` tombstones), production rollout is deliberately split into two stages:

- **Stage 1 (Reversible Native Workers Cutover — current config):**
  - `wrangler.jsonc` runs `cloudflare/worker.ts` natively with `compatibility_date: "2026-10-22"`, `compatibility_flags: ["nodejs_als", "enable_request_signal", "global_fetch_strictly_public"]`, `workers_dev: false`, `MCP_ALLOWED_HOSTS: "mcp.presscart.com"`, `triggers: { "crons": [] }` (explicitly clearing the old `*/30` cron), three Workers `ratelimits` bindings (`OAUTH_AUTHORIZE_LIMITER` `3101`, `OAUTH_REGISTER_LIMITER` `3102`, `OAUTH_TOKEN_LIMITER` `3103`), the `PRESSCART_API` Service Binding (`"services": [{ "binding": "PRESSCART_API", "service": "presscart-api" }]`), and **no** `"containers"` array.
  - Because `presscart-api` (`api.presscart.com` in production) and `presscart-api-staging` (staging) are Cloudflare Workers on the same account as `presscart-mcp`, `PRESSCART_API` routes API requests in-colo with zero Cloudflare Error 1042 and no public internet hop (`presscart-mcp` binds `presscart-api` in production; `env.staging` deploys `presscart-mcp-staging` via `npx wrangler deploy --env staging` with `presscart-api-staging` and staging rate-limit namespaces `3111`/`3112`/`3113`). `global_fetch_strictly_public` is also enabled as defense-in-depth if the Service Binding is ever omitted.
  - `cloudflare/worker.ts` retains an inert `export class McpContainer extends DurableObject<Env> {}` and harmless no-op `scheduled()` handler while `"durable_objects"` and `"exports": { "McpContainer": { "type": "durable-object", "storage": "sqlite" } }` stay intact so zero DO lifecycle boundary is crossed during the bake window.
  - Secrets (`MCP_INTERNAL_AUTH_TOKEN`, `POSTHOG_KEY`) are managed with `wrangler secret put` and preserved across deploys.

#### 1. Pre-Cutover Cloudflare Zone WAF Gate (Mandatory Before Stage 1 Deploy)

Cloudflare's default URL Normalization decodes unreserved percent-encoded ASCII characters (for example `/%6dcp`, `/mcp/open%61i`, `/oauth/tok%65n`), collapses repeated slashes (`//mcp`, `//mcp/openai`, `/mcp//openai`, `/oauth//register`), and resolves dot segments (`/mcp/.`, `/x/../mcp`, `/mcp/./openai`, `/mcp/x/../openai`) before `request.url` reaches the Worker.

Because `workers_dev` is disabled (`"workers_dev": false`), all production traffic enters solely through `mcp.presscart.com`. Since `mcp.presscart.com` has **zero** legitimate percent-encoded or dot-segment URL paths, enable a Cloudflare **Zone WAF Custom Rule** on `presscart.com` covering all paths on `mcp.presscart.com` (bare `/mcp`, `/mcp/*`, `/oauth/*`, and `/.well-known/*`) before deploying Stage 1:

- **Rule expression:**
  ```text
  (http.host eq "mcp.presscart.com" and raw.http.request.uri.path ne http.request.uri.path)
  ```
- **Action:** `Block`
  - **Default WAF `Block` action (recommended):** returns HTTP **`403`** (unambiguously distinct from a Worker `404`). Confirm every alias returns **`403`** AND verify the rule fired in Cloudflare Dashboard **Security → Events** before cutover.
  - **Custom Block Response (`404` on an eligible plan):** configure a distinct custom header or response body marker (so you do not mistake a Worker `404` for a WAF block!) AND confirm the WAF rule match in Cloudflare Dashboard **Security → Events** before cutover.

Verify the WAF rule BEFORE and AFTER deploying Stage 1 using `curl --path-as-is` (so `curl` does not pre-normalize dot segments or repeated slashes):

```bash
# Non-canonical aliases across bare /mcp, /oauth/*, /mcp/openai, and /.well-known/* MUST trigger
# an unambiguous Cloudflare WAF block (HTTP 403 for default Block, or HTTP 404 + your custom WAF
# marker header/body). Print response headers (-D -) and body so you verify the WAF status/marker
# directly — NEVER treat a bare 404 without checking your WAF marker and Security -> Events as proof!
for alias in \
  "/%6dcp" \
  "//mcp" \
  "/mcp/." \
  "/x/../mcp" \
  "/oauth/tok%65n" \
  "/oauth//register" \
  "/mcp/open%61i" \
  "//mcp/openai" \
  "/mcp//openai" \
  "/mcp/./openai" \
  "/mcp/x/../openai" \
  "/.well-known/oauth-protected-resource/mcp/open%61i" \
  "/.well-known/oauth-protected-resource/%6dcp"; do
  echo "=== ${alias} ==="
  curl --path-as-is -sS -D - "https://mcp.presscart.com${alias}"
  echo ""
done

# Canonical control MUST succeed (HTTP 200):
curl -sS -o /dev/null -w 'canonical control -> HTTP %{http_code}\n' \
  https://mcp.presscart.com/.well-known/oauth-protected-resource/mcp/openai
```

Before deploying Stage 1, open Cloudflare Dashboard **Security → Events**, filter by `Host: mcp.presscart.com`, and verify the exact WAF Custom Rule matched the test requests above.

#### 2. Deploy & Verify Stage 1

```bash
export CLOUDFLARE_ACCOUNT_ID=<account-id>

# Local release gate
npm run check
npm test
npm run test:worker
npm run build
npx -y wrangler@4.171.0 deploy --dry-run --outdir /tmp/presscart-mcp-dry && rm -rf /tmp/presscart-mcp-dry
npx -y wrangler@4.171.0 deploy --env staging --dry-run --outdir /tmp/presscart-mcp-staging-dry && rm -rf /tmp/presscart-mcp-staging-dry

# Deploy staging native Worker (presscart-mcp-staging -> presscart-api-staging)
npx wrangler deploy --env staging

# Deploy Stage 1 production native Worker (presscart-mcp -> presscart-api)
npx -y wrangler@4.171.0 deploy --message "vX.Y.Z (<sha>) native workers mcp-2.0" --tag "vX.Y.Z-on-<sha>"
npx -y wrangler@4.171.0 deployments list --name presscart-mcp
```

Post-deploy live checks:

```bash
# Health + MCP Server Card (both SEP-2127 and .well-known alias)
curl -sf https://mcp.presscart.com/health
curl -sfI https://mcp.presscart.com/mcp/server-card
curl -sfI https://mcp.presscart.com/.well-known/mcp/server-card.json

# OAuth discovery + CORS
curl -sfI https://mcp.presscart.com/.well-known/oauth-protected-resource
curl -sfI https://mcp.presscart.com/.well-known/oauth-authorization-server

# Unauthenticated GET /mcp -> 401 with RFC 9728 WWW-Authenticate challenge
curl -i https://mcp.presscart.com/mcp

# Confirm workers.dev is disabled (must not serve production MCP traffic)
curl -s -o /dev/null -w 'workers.dev -> HTTP %{http_code}\n' https://presscart-mcp.edgar-e6b.workers.dev/health
```

Re-run the `curl --path-as-is` WAF alias + canonical control checks above and verify live MCP `2026-07-28` (`server/discover`, `tools/list`, `skills/list`) and `2025-11-25` (`initialize`, `tools/list`, `tools/call`) requests.

#### 3. Stage 1 Rollback Procedure (Verified Reversible)

Because Stage 1 does not delete the `McpContainer` Durable Object export or the Container application:

```bash
npx -y wrangler@4.171.0 deployments list --name presscart-mcp
npx -y wrangler@4.171.0 rollback <previous-version-id> --name presscart-mcp
```

After rolling back:
1. Verify the rolled-back Worker forwards a live `/health` and MCP request through the retained Container application.
2. Restore the `*/30 * * * *` keep-alive cron trigger in Cloudflare Dashboard (**Workers & Pages → presscart-mcp → Settings → Triggers → Cron Triggers**), or redeploy the prior git tag that still declares `"triggers": { "crons": ["*/30 * * * *"] }`.

*(Blue-Green alternative: deploy the native Worker under a new Worker name, verify all checks against staging/preview routes, and flip the `mcp.presscart.com` Custom Domain in Cloudflare Dashboard.)*

#### 4. Stage 2 Retirement (Follow-Up PR After Stage 1 Bake Window)

Once Stage 1 has baked cleanly in production and rollback to the Container path is no longer needed:

1. Remove `cloudflare/forwarding.ts`, `cloudflare/forwarding.test.ts`, `cloudflare/readiness.ts`, `cloudflare/readiness.test.ts`, the `Dockerfile`, the no-op `scheduled()` handler, `"triggers"`, the inert `McpContainer` class export, and `"durable_objects"` from `wrangler.jsonc`.
2. Replace `"exports"` in `wrangler.jsonc` with the declarative Durable Object deletion tombstone (**omitting `"storage"`**):
   ```jsonc
   "exports": { "McpContainer": { "type": "durable-object", "state": "deleted" } }
   ```
   and run `npx -y wrangler@4.171.0 deploy` to drop the DO SQLite namespace.
3. Delete the orphaned Container application to stop Container billing:
   ```bash
   npx -y wrangler@4.171.0 containers list
   npx -y wrangler@4.171.0 containers delete <container-app-id>
   ```
4. On the following deploy, remove `"exports"` from `wrangler.jsonc`.

### Direct API-token mode (local/self-hosted Node)

If `MCP_OAUTH_ENABLED` is unset or `false`, clients can connect to `/mcp` directly by passing the user's Presscart API token via `X-Presscart-API-Token` on **every** authenticated request:

```bash
PRESSCART_API_URL=https://api.presscart.com
MCP_HOST=0.0.0.0
MCP_PORT=8787
MCP_SERVER_URL=http://127.0.0.1:8787/mcp
npm run start:http
```

Example MCP `2026-07-28` request in direct API-token mode:

```bash
curl -X POST http://127.0.0.1:8787/mcp \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -H 'MCP-Protocol-Version: 2026-07-28' \
  -H 'MCP-Method: tools/list' \
  -H 'X-Presscart-API-Token: pc_...' \
  --data '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{},"io.modelcontextprotocol/clientInfo":{"name":"example","version":"1.0.0"}}}}'
```

## Client Setup

### Claude and Claude Desktop

Remote MCP servers for Claude and Claude Desktop are added in the product UI, not via `claude_desktop_config.json`.

1. Open `Settings > Connectors`.
2. Add a custom remote MCP connector.
3. Enter your MCP server URL:

```text
https://mcp.presscart.com/mcp
```

4. Start the OAuth flow when prompted.
5. Approve or deny the delegated access request in the Presscart consent UI.

### Claude Code

Add the remote server from the CLI:

```bash
claude mcp add --transport http presscart https://mcp.presscart.com/mcp
```

Then run Claude Code and use `/mcp` if it prompts you to complete OAuth authentication.

### Codex

Add the remote server from the CLI:

```bash
codex mcp add presscart --url https://mcp.presscart.com/mcp
codex mcp login presscart
```

Codex supports remote Streamable HTTP MCP servers with OAuth. The configured MCP URL and the `WWW-Authenticate` `resource_metadata` URL should both use the MCP public hostname.

Quick verification:

```bash
curl -i https://mcp.presscart.com/mcp
curl -s https://mcp.presscart.com/.well-known/oauth-protected-resource/mcp | jq
```

### Cursor

Add the server in `.cursor/mcp.json` for a project, or `~/.cursor/mcp.json` for your user profile:

```json
{
  "mcpServers": {
    "presscart": {
      "url": "https://mcp.presscart.com/mcp"
    }
  }
}
```

Cursor supports OAuth for remote HTTP MCP servers. Once added, use Cursor's MCP UI to connect/authenticate.

### VS Code / GitHub Copilot Chat

Add the server in `.vscode/mcp.json` for a workspace, or in your user `mcp.json`:

```json
{
  "servers": {
    "presscart": {
      "type": "http",
      "url": "https://mcp.presscart.com/mcp"
    }
  }
}
```

Then open Copilot Chat in Agent mode and complete the OAuth flow when VS Code prompts you.

### GitHub Copilot Coding Agent on GitHub.com

GitHub's coding agent currently does not support remote MCP servers that use OAuth. If you need GitHub-hosted Copilot integration today, use direct API-token mode (`MCP_OAUTH_ENABLED=false` with static `X-Presscart-API-Token` header on every request), or use VS Code/Copilot Chat locally.

### ChatGPT

ChatGPT uses remote MCP servers through Developer Mode and Apps settings rather than a local config file.

1. Enable Developer Mode in ChatGPT.
2. Go to `Settings > Apps` and create a new app for your remote MCP server.
3. Enter:

```text
https://mcp.presscart.com/mcp
```

4. Choose OAuth as the authentication mechanism.
5. Complete the OAuth flow and approve the delegated access request in Presscart.

Notes:
- ChatGPT currently supports remote servers only, not local MCP servers.
- Business and Enterprise/Edu have the fullest MCP app support; availability differs by plan.

## OpenAI plugin

`plugins/openai/` holds the Presscart `0.2.0` package for the OpenAI plugin directory, connecting to the read-only `/mcp/openai` directory endpoint with two account skills (`check-order-status`, `report-campaign-progress`).
Test and package it with `cd plugins/openai && npm test && npm run package -- --mcp-url https://<production-mcp-host>/mcp/openai` (output goes to the gitignored `dist/`). To rebuild, run `rm -rf dist` first; the packager intentionally refuses to overwrite an existing archive.
Release blockers and portal submission notes are in `plugins/openai/SUBMISSION.md`.
