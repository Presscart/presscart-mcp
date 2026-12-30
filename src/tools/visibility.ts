import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';

import {
  createPresscartApiClient,
  requirePermission,
  type ServerOptions,
} from '../utils/tool-context.js';
import { jsonResult } from '../utils/tool-result.js';
import { teamRoute } from '../utils/team-routes.js';
import { additiveWriteTool, readOnlyTool } from './metadata.js';
import { CANONICAL_TOOL_OUTPUT_SCHEMAS } from './output-schemas.js';
import { teamSlugSchema, uuidSchema } from './schemas.js';

const VISIBILITY_BASE = '/visibility-unwrapped';

const panelIdSchema = uuidSchema.describe(
  'AI Visibility panel ID, from get_visibility_panel_state (panels[].panel_id).'
);
const waveIdSchema = uuidSchema.describe(
  'AI Visibility wave ID, for example latest_wave.wave_id from get_visibility_panel_state or gaps.wave_id from get_visibility_gaps.'
);

const waveRunPromptSchema = z.object({
  prompt: z.string().trim().min(1).max(280).describe('Question to ask the AI engines, up to 280 characters.'),
  prompt_type: z
    .enum(['unbranded', 'branded'])
    .optional()
    .describe('unbranded prompts do not name the brand; branded prompts do.'),
  topic: z.string().trim().min(1).max(80).nullish().describe('Optional short topic label.'),
});

function visibilityPanelRoute(teamSlug: string, panelId: string, path: string) {
  return teamRoute(teamSlug, `${VISIBILITY_BASE}/panels/${panelId}${path}`);
}

export function registerVisibilityTools(server: McpServer, options: ServerOptions) {
  server.registerTool(
    'get_visibility_panel_state',
    {
      title: 'Get AI Visibility Panel State',
      description:
        'List the AI Visibility panels tracked for a Presscart team: each panel_id, domain, brand_name, profile_id, tracked engines, daily prompts (schedule.ordered_prompts), and the latest wave status (queued, running, completed, failed). Call this first in the AI Visibility workflow to discover the panel_id that get_visibility_overview, get_visibility_gaps, and run_visibility_wave need, and the latest_wave.wave_id that get_visibility_citations needs. Pass profile_id to limit the result to one brand profile. An empty panels array means no AI Visibility panel exists yet for the team. Use list_teams first if team_slug is unknown.',
      inputSchema: z.object({
        team_slug: teamSlugSchema,
        profile_id: uuidSchema
          .optional()
          .describe('Optional brand profile ID from list_profiles to filter panels.'),
      }),
      outputSchema: CANONICAL_TOOL_OUTPUT_SCHEMAS.get_visibility_panel_state,
      annotations: readOnlyTool,
    },
    async (input, extra) => {
      requirePermission(extra, options, 'visibility.read');
      const api = createPresscartApiClient(extra, options);
      const response = await api.get(
        teamRoute(input.team_slug, `${VISIBILITY_BASE}/panels/state`),
        { profile_id: input.profile_id }
      );
      return jsonResult(response);
    }
  );

  server.registerTool(
    'get_visibility_overview',
    {
      title: 'Get AI Visibility Overview',
      description:
        'Get the headline AI Visibility metrics for one panel wave: brand mention rate and cited rate per AI engine with the previous-wave value for each, engine_spread (strongest engine, weakest engine, and the gap in points), top competitors by share of mentions, and highlights. Engines are always reported separately and never blended into one average, so compare them engine by engine. Defaults to the latest completed wave; pass wave_id to inspect another wave and compare_to_wave_id to choose the baseline for the deltas. Also returns placements, the team placements that went live inside the measured window. Call get_visibility_panel_state first to get panel_id. Use this to measure change after placements are published, then confirm with run_visibility_wave if a fresh wave is needed.',
      inputSchema: z.object({
        team_slug: teamSlugSchema,
        panel_id: panelIdSchema,
        wave_id: waveIdSchema.optional(),
        compare_to_wave_id: uuidSchema
          .optional()
          .describe('Optional earlier wave ID to compare against.'),
      }),
      outputSchema: CANONICAL_TOOL_OUTPUT_SCHEMAS.get_visibility_overview,
      annotations: readOnlyTool,
    },
    async (input, extra) => {
      requirePermission(extra, options, 'visibility.read');
      const api = createPresscartApiClient(extra, options);
      const response = await api.get(
        visibilityPanelRoute(input.team_slug, input.panel_id, '/overview'),
        { wave_id: input.wave_id, compare_to_wave_id: input.compare_to_wave_id }
      );
      return jsonResult(response);
    }
  );

  server.registerTool(
    'get_visibility_gaps',
    {
      title: 'Get AI Visibility Citation Gaps',
      description:
        'Get the citation gaps of an AI Visibility panel: third-party sources that AI engines cited in answers where the brand was not mentioned or cited, ranked by gap_score. Each gap is matched against the live Presscart Discover catalog when possible: catalog_match carries outlet_id, outlet_slug, name, starting_price_cents (integer cents, or null when unknown), turnaround_days, and discover_url. action_state says what to do next: buy_in_discover (a matching Presscart outlet exists, so quote or order a placement with the outlet and order tools), request_outlet (no catalog match yet, so the outlet can be requested), community (a forum or community source, not a purchasable placement), your_site (the brand own domain), or competitor (a competitor source, excluded unless include_competitors is true). Prices are starting prices and not a quote; check the outlet products before ordering. Does not guarantee that a placement changes what AI engines cite. Uses the latest completed wave unless wave_id is given, and answers 404 when the panel has no completed wave yet (check get_visibility_panel_state). Call get_visibility_panel_state first to get panel_id.',
      inputSchema: z.object({
        team_slug: teamSlugSchema,
        panel_id: panelIdSchema,
        wave_id: waveIdSchema.optional(),
        include_competitors: z
          .boolean()
          .optional()
          .describe('Include sources classified as competitors. Defaults to false.'),
      }),
      outputSchema: CANONICAL_TOOL_OUTPUT_SCHEMAS.get_visibility_gaps,
      annotations: readOnlyTool,
    },
    async (input, extra) => {
      requirePermission(extra, options, 'visibility.read');
      const api = createPresscartApiClient(extra, options);
      const response = await api.get(
        visibilityPanelRoute(input.team_slug, input.panel_id, '/gaps'),
        {
          wave_id: input.wave_id,
          include_competitors: input.include_competitors,
        }
      );
      return jsonResult(response);
    }
  );

  server.registerTool(
    'get_visibility_citations',
    {
      title: 'Get AI Visibility Citations',
      description:
        'Get every source cited by AI engines in one AI Visibility wave. view=domains (default) returns cited registrable domains with citation_count, answer_count, engines, and brand_mentioned_rate; view=urls returns the exact cited pages. Each row can include catalog_match and action_state, the same fields get_visibility_gaps returns, and gaps lists the rows where the brand was not mentioned. Set own_only=true to see only citations of the brand own domain. limit caps the rows returned (1 to 200). Needs a wave_id: use latest_wave.wave_id from get_visibility_panel_state or wave_id from get_visibility_gaps. Prefer get_visibility_gaps for a ranked buying list and use this tool to inspect the exact URLs behind it.',
      inputSchema: z.object({
        team_slug: teamSlugSchema,
        wave_id: waveIdSchema,
        view: z
          .enum(['domains', 'urls'])
          .optional()
          .describe('domains (default) groups by registrable domain; urls lists exact cited pages.'),
        own_only: z
          .boolean()
          .optional()
          .describe('Only return citations of the brand own domain.'),
        limit: z.number().int().min(1).max(200).optional(),
      }),
      outputSchema: CANONICAL_TOOL_OUTPUT_SCHEMAS.get_visibility_citations,
      annotations: readOnlyTool,
    },
    async (input, extra) => {
      requirePermission(extra, options, 'visibility.read');
      const api = createPresscartApiClient(extra, options);
      const response = await api.get(
        teamRoute(input.team_slug, `${VISIBILITY_BASE}/waves/${input.wave_id}/citations`),
        {
          view: input.view,
          own_only: input.own_only,
          limit: input.limit,
        }
      );
      return jsonResult(response);
    }
  );

  server.registerTool(
    'suggest_visibility_prompts',
    {
      title: 'Suggest AI Visibility Prompts',
      description:
        'Generate starter unbranded commercial buyer prompts and competitor names for a brand domain before starting AI Visibility tracking. Read-only and free ($0/mo, no credit card). Call this when get_visibility_panel_state returns an empty panels array so you can review up to 5 starter unbranded buyer prompts with the user before calling run_visibility_wave.',
      inputSchema: z.object({
        team_slug: teamSlugSchema,
        domain: z
          .string()
          .trim()
          .min(1)
          .max(255)
          .describe('Brand website domain, for example example.com.'),
        brand_name: z.string().trim().min(1).max(120).optional(),
        profile_id: uuidSchema.optional().describe('Optional brand profile ID from list_profiles.'),
      }),
      outputSchema: CANONICAL_TOOL_OUTPUT_SCHEMAS.suggest_visibility_prompts,
      annotations: readOnlyTool,
    },
    async (input, extra) => {
      requirePermission(extra, options, 'visibility.read');
      const { team_slug, ...rest } = input;
      const body = Object.fromEntries(
        Object.entries(rest).filter(([, value]) => value !== undefined)
      );
      const api = createPresscartApiClient(extra, options);
      const response = await api.post(
        teamRoute(team_slug, `${VISIBILITY_BASE}/panels/suggest-prompts`),
        body
      );
      return jsonResult(response);
    }
  );

  server.registerTool(
    'run_visibility_wave',
    {
      title: 'Run AI Visibility Wave',
      description:
        'Create a brand AI Visibility panel or start a new measurement wave. The first panel tracks up to 5 unbranded buyer prompts daily on ChatGPT and Google AI Mode for $0/mo with no credit card required; extra prompts or engines beyond the free tier may draw from Presscart Balance. The wave is queued and returns status "queued"; poll get_visibility_panel_state until latest_wave.status is "completed", then call get_visibility_overview and get_visibility_gaps. This is a side-effecting call with no dry run: tell the user what will run (domain, prompts, engines, and whether it is inside the $0/mo free tier) and get their explicit confirmation before calling, and never call it just to refresh data you can already read. Do not call it again while latest_wave.status is "queued" or "running". If get_visibility_panel_state returns an empty panels array, call suggest_visibility_prompts first to generate up to 5 starter prompts. For an existing panel, take domain, brand_name, profile_id, and prompts (from schedule.ordered_prompts, at most 5) from get_visibility_panel_state. Competitors is optional (up to 10 names). Set save_domain_to_profile only if the user asks to store the domain on the profile. Results are measurements of what AI engines answered on that run and are not a guarantee of future citations.',
      inputSchema: z.object({
        team_slug: teamSlugSchema,
        domain: z
          .string()
          .trim()
          .min(1)
          .max(255)
          .describe('Brand website domain, for example example.com.'),
        brand_name: z.string().trim().min(1).max(120),
        profile_id: uuidSchema.optional().describe('Brand profile ID from list_profiles.'),
        competitors: z.array(z.string().trim().min(1).max(80)).max(10).optional(),
        prompts: z.array(waveRunPromptSchema).min(1).max(5),
        save_domain_to_profile: z.boolean().optional(),
      }),
      outputSchema: CANONICAL_TOOL_OUTPUT_SCHEMAS.run_visibility_wave,
      annotations: additiveWriteTool,
    },
    async (input, extra) => {
      requirePermission(extra, options, 'visibility.write');
      const { team_slug, ...rest } = input;
      const body = Object.fromEntries(
        Object.entries(rest).filter(([, value]) => value !== undefined)
      );
      const api = createPresscartApiClient(extra, options);
      const response = await api.post(teamRoute(team_slug, `${VISIBILITY_BASE}/panels`), body);
      return jsonResult(response);
    }
  );
}
