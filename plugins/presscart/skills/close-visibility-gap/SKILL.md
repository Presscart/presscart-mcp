---
name: close-visibility-gap
description: Turn SEO, AEO, OpenSEO, or backlink competitor gaps into an upfront-priced, compliant media placement shortlist and order quote on Presscart. Use after running an AI visibility, OpenSEO, Ahrefs, or Google Search Console audit when the user wants to close off-site authority gaps.
---

# Close Visibility & Authority Gaps with Presscart

Use this workflow when a user already has SEO, AEO, or competitor mention gaps (for example from OpenSEO, Ahrefs, Google Search Console, or Presscart's Visibility Index) and wants to turn them into concrete, vetted editorial placements.

## Guardrails

- Always disclose clearly that Presscart placements are disclosed paid editorial content.
- Never promise guaranteed Google rankings, indexing, or AI citations. Publication is guaranteed under Placement Assurance; search rankings and AI citations remain independent platform decisions.
- Never place a paid order or spend credits without explicit human confirmation of the final outlet shortlist, total price, disclosure labels, and draft policy.

## Step 1: Benchmark the Gap (Zero Auth via `presscart-public`)

If the user has not already supplied a gap list, run keyless checks first using `presscart-public`:

1. Call `search_visibility_index` for the user's brand or domain.
2. If indexed, call `get_brand_visibility_profile` for its 4-engine AI share of voice and category competitors. If not indexed, call `check_live_brand_visibility` on the domain.
3. Optionally call `monitor_brand_mentions` with a named competitor to spot recent editorial outlets covering the competitor.

## Step 2: Check Account & Catalog Access (`presscart` OAuth MCP)

1. Call `list_teams` and `list_profiles` to resolve `team_id` and `profile_id`.
2. If catalog calls return a `CLIENT_NDA_REQUIRED` error, share the returned `/marketplace` NDA URL with the human user so they can accept the 10-second wholesale publisher NDA.

## Step 3: Build a Priced Shortlist Matching Constraints

1. Call `list_publications` filtered by the user's target niche, Domain Rating (DR), price ceiling, turnaround, and link/disclosure preferences.
2. Shortlist 3 to 5 strong-fit outlets and present a clean comparison table containing:
   - Publication name & DR / traffic context
   - Exact upfront price (and optional writing fee)
   - Disclosure / sponsored label & link type (`dofollow` / `nofollow` / `sponsored`)
   - Byline policy & expected turnaround days
   - Any acceptance restrictions or prohibited topics

## Step 4: Dry-Run Quote Before Any Spend

1. Call `quote_order` (and `get_team_funding` to check available credits and spend caps) before calling any order creation tool.
2. Present the exact total, credit balance impact, and whether human spend-cap approval will be triggered (`202 pending_approval`).
3. Wait for explicit human approval before submitting an order or creating a checkout link.
