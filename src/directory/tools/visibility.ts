import { z } from 'zod';

import { teamRoute } from '../../utils/team-routes.js';
import { createPresscartApiClient } from '../../utils/tool-context.js';
import {
  getVisibilityOverviewResultSchema,
  getVisibilityPanelStateResultSchema,
} from '../output-schemas.js';
import {
  buildGetVisibilityOverviewResult,
  buildGetVisibilityPanelStateResult,
} from '../results.js';
import { defineDirectoryTool, directoryTeamSlugSchema } from './definition.js';

const VISIBILITY_BASE = '/visibility-unwrapped';

export const getVisibilityPanelStateTool = defineDirectoryTool({
  name: 'get_visibility_panel_state',
  title: 'Get AI Visibility Panel State',
  description:
    'List the AI Visibility panels tracked for a Presscart team: panel id, brand name, domain, wave count, and latest wave status. Call this first to find a panel_id for get_visibility_overview. Requires team_slug from list_teams.',
  inputSchema: {
    team_slug: directoryTeamSlugSchema,
    profile_id: z.guid().optional().describe('Optional profile id from list_profiles.'),
  },
  outputSchema: getVisibilityPanelStateResultSchema,
  handler: async (input, extra, options) => {
    const api = createPresscartApiClient(extra, options);
    const response = await api.get<unknown>(
      teamRoute(input.team_slug, `${VISIBILITY_BASE}/panels/state`),
      { profile_id: input.profile_id }
    );
    return buildGetVisibilityPanelStateResult(response);
  },
});

export const getVisibilityOverviewTool = defineDirectoryTool({
  name: 'get_visibility_overview',
  title: 'Get AI Visibility Overview',
  description:
    'Get read-only AI Visibility headline metrics for one panel wave: mention rate and cited rate reported separately by AI engine, top competitors in unbranded answers, and measurement highlights. Requires team_slug from list_teams and panel_id from get_visibility_panel_state.',
  inputSchema: {
    team_slug: directoryTeamSlugSchema,
    panel_id: z.guid().describe('Panel id from get_visibility_panel_state.'),
    wave_id: z.guid().optional().describe('Optional wave id; defaults to latest completed wave.'),
    compare_to_wave_id: z
      .guid()
      .optional()
      .describe('Optional earlier wave id to compare engine deltas against.'),
  },
  outputSchema: getVisibilityOverviewResultSchema,
  handler: async (input, extra, options) => {
    const api = createPresscartApiClient(extra, options);
    const response = await api.get<unknown>(
      teamRoute(
        input.team_slug,
        `${VISIBILITY_BASE}/panels/${encodeURIComponent(input.panel_id)}/overview`
      ),
      {
        wave_id: input.wave_id,
        compare_to_wave_id: input.compare_to_wave_id,
      }
    );
    return buildGetVisibilityOverviewResult(response);
  },
});
