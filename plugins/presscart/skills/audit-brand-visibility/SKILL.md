---
name: audit-brand-visibility
description: Run a zero-login AI visibility, media mention, and 4-level agent readiness audit for any brand or domain using Presscart's keyless public MCP server.
---

# Audit Brand Visibility & Agent Readiness (Keyless)

Use this workflow when a user asks how visible a brand is in AI answers (ChatGPT, Perplexity, Claude, Gemini), whether AI crawlers can read their site, or which news outlets recently covered them versus a competitor.

## Step 1: Run Keyless Diagnostics (`presscart-public`)

No Presscart account or API key is required for any step below:

1. **AI Visibility:** Call `search_visibility_index` for the brand/domain. If found, call `get_brand_visibility_profile`. If not found, call `check_live_brand_visibility` with the domain (note that unindexed checks run a 3-prompt exploratory check on an open model and add the domain to the public community index).
2. **Agent Readiness:** Call `check_agent_readiness` on the domain for its 0-100 score across Reachable, Findable, Readable, and Agent Discovery, plus `check_ai_crawlers` for `robots.txt` bot rules.
3. **Recent Editorial Coverage:** Call `monitor_brand_mentions` (with an optional competitor) to inspect recent news and Hacker News mentions and which covering outlets appear in Presscart's 134 verified AI-cited publishers.

## Step 2: Present an Honest, Evidence-Backed Summary

Separate **technical site readiness** from **off-site editorial coverage**:
- High technical readiness helps crawlers read the site, but does not by itself cause AI recommendations.
- Highlight concrete technical blockers first (blocked AI crawlers, missing canonical/JSON-LD, JS-only content) and off-site coverage gaps second.
- If the user wants continuous daily tracking across ChatGPT and Google AI Mode (5 buyer prompts daily, $0/mo, no credit card) or wants to price editorial placements, hand off to the `close-visibility-gap` skill or `https://app.presscart.com/register?domain=<host>`.
