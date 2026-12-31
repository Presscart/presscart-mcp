# Presscart Agent Plugin

Official multi-client plugin bundle for **Claude Code**, **Cursor**, **Codex**, and **Grok Bot**.

## Included MCP Servers (`.mcp.json`)

- **`presscart`** (`https://mcp.presscart.com/mcp`): Authenticated OAuth 2.1 MCP server for browsing 1,700+ vetted publications, quoting orders, tracking campaigns and articles, and managing free daily 5x2 AI Visibility tracking.
- **`presscart-public`** (`https://www.presscart.com/api/public/mcp`): Keyless public MCP server (11 tools, zero login) for Agent Readiness audits, Visibility Index brand lookups, live domain checks, and media mention monitoring.

## Included Agent Skills (`skills/`)

- **`audit-brand-visibility`**: Keyless brand AI visibility, media mention, and 4-level Agent Readiness audit.
- **`close-visibility-gap`**: Chain any SEO/AEO/OpenSEO/GSC gap list directly into an upfront-priced Presscart shortlist and dry-run order quote with explicit human confirmation before spend.

## Install

### Claude Code
```bash
/plugin marketplace add Presscart/presscart-mcp
/plugin install presscart@presscart
```

### Cursor
Add `Presscart/presscart-mcp` as a plugin marketplace (reads `.cursor-plugin/marketplace.json`) and install `presscart`.

### Codex CLI / OpenClaw / Standalone MCP
```bash
codex mcp add presscart --url https://mcp.presscart.com/mcp
codex mcp add presscart-public --url https://www.presscart.com/api/public/mcp
```
