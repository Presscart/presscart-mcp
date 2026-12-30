import { z } from 'zod';

import type { DirectoryToolName } from './policy.js';

// Directory outputs are builder-shaped, not backend-shaped: every object node is
// z.strictObject so a key a builder did not intend fails the call instead of leaking.
export type DirectoryResultSchema = z.ZodObject<z.ZodRawShape, z.core.$strict>;

const nullableString = z.string().nullable();
const nullableNumber = z.number().nullable();
const nullableBoolean = z.boolean().nullable();

const paginationShape = {
  total_records: nullableNumber,
  total_pages: nullableNumber,
  current_page: nullableNumber,
  next_page: nullableNumber,
  previous_page: nullableNumber,
};

const profileRefSchema = z.strictObject({ id: nullableString, name: nullableString });

const includeSchema = z.strictObject({
  channel_type: nullableString,
  placement_type: nullableString,
});

const outletRefSchema = z.strictObject({ name: nullableString, website_url: nullableString });

const orderLineItemShape = {
  id: nullableString,
  name: nullableString,
  product_type_name: nullableString,
  quantity: nullableNumber,
  outlet: outletRefSchema.nullable(),
  includes: z.array(includeSchema).nullable(),
};

const orderLineItemSchema = z.strictObject(orderLineItemShape);

export const orderItemRefSchema = z.strictObject({
  id: nullableString,
  campaign_id: nullableString,
});

const orderDetailLineItemSchema = z.strictObject({
  ...orderLineItemShape,
  order_items: z.array(orderItemRefSchema).nullable(),
});

const orderShape = {
  id: nullableString,
  reference_number: nullableString,
  status: nullableString,
  created_at: nullableString,
  date_paid: nullableString,
};

export const getUserResultSchema = z.strictObject({
  id: z.string().optional(),
  name: z
    .string()
    .optional()
    .describe(
      "The account holder's name from their Presscart profile, or from their sign-in details if that lookup fails."
    ),
  team_id: z.string().optional(),
});

export const teamSummarySchema = z.strictObject({
  id: nullableString,
  name: nullableString,
  slug: nullableString,
  type: nullableString,
  is_publisher: nullableBoolean,
  role: nullableString,
  profiles: z.array(profileRefSchema).nullable(),
});

export const listTeamsResultSchema = z.strictObject({
  records: z.array(teamSummarySchema),
  ...paginationShape,
});

export const getTeamResultSchema = z.strictObject({
  id: nullableString,
  name: nullableString,
  slug: nullableString,
  type: nullableString,
  profiles: z.array(profileRefSchema).nullable(),
});

export const profileSummarySchema = z.strictObject({
  id: nullableString,
  name: nullableString,
  team_id: nullableString,
  type: nullableString,
  website_url: nullableString,
});

export const listProfilesResultSchema = z.strictObject({
  records: z.array(profileSummarySchema),
  ...paginationShape,
});

export const orderSummarySchema = z.strictObject({
  ...orderShape,
  line_items: z.array(orderLineItemSchema).nullable(),
});

export const listProfileOrdersResultSchema = z.strictObject({
  records: z.array(orderSummarySchema),
  ...paginationShape,
});

export const getOrderResultSchema = z.strictObject({
  ...orderShape,
  line_items: z.array(orderDetailLineItemSchema).nullable(),
});

export const campaignSummarySchema = z.strictObject({
  id: nullableString,
  name: nullableString,
  reference: nullableString,
  profile_id: nullableString,
  created_at: nullableString,
  updated_at: nullableString,
  article_count: nullableNumber,
  published_count: nullableNumber,
});

export const listCampaignsResultSchema = z.strictObject({
  records: z.array(campaignSummarySchema),
  ...paginationShape,
});

export const getCampaignResultSchema = z.strictObject({
  id: nullableString,
  name: nullableString,
  reference: nullableString,
  status: nullableString,
  description: nullableString,
  target_date: nullableString,
  profile: profileRefSchema.nullable(),
  objectives: nullableString,
  keywords: nullableString,
  target_audience: nullableString,
  tone: nullableString,
  total_articles: nullableNumber,
});

export const campaignArticleSchema = z.strictObject({
  id: nullableString,
  name: nullableString,
  live_url: nullableString,
  article_page_url: nullableString,
  status: z
    .strictObject({ name: nullableString, prefix: nullableString, effective_at: nullableString })
    .nullable(),
  outlet: outletRefSchema.nullable(),
  includes: z.array(includeSchema).nullable(),
  expected_completion_date: nullableString,
});

export const listCampaignArticlesResultSchema = z.strictObject({
  records: z.array(campaignArticleSchema),
  total_records: nullableNumber,
});

export const getCampaignArticleStatusResultSchema = z.strictObject({
  statuses: z.array(
    z.strictObject({ name: nullableString, prefix: nullableString, count: z.number() })
  ),
});

const visibilityLatestWaveSchema = z.strictObject({
  wave_id: nullableString,
  label: nullableString,
  status: nullableString,
  prompt_count: nullableNumber,
  answer_count: nullableNumber,
  created_at: nullableString,
});

const visibilityPanelSummarySchema = z.strictObject({
  panel_id: nullableString,
  domain: nullableString,
  brand_name: nullableString,
  profile_id: nullableString,
  wave_count: nullableNumber,
  latest_wave: visibilityLatestWaveSchema.nullable(),
});

export const getVisibilityPanelStateResultSchema = z.strictObject({
  panels: z.array(visibilityPanelSummarySchema),
  deck_count: nullableNumber,
});

const visibilityEngineRateSchema = z.strictObject({
  engine: nullableString,
  label: nullableString,
  mention_rate: nullableNumber,
  mention_rate_prev: nullableNumber,
  cited_rate: nullableNumber,
  cited_rate_prev: nullableNumber,
});

const visibilityCompetitorSchema = z.strictObject({
  name: nullableString,
  mentions: nullableNumber,
  share: nullableNumber,
  is_brand: nullableBoolean,
});

export const getVisibilityOverviewResultSchema = z.strictObject({
  panel: visibilityPanelSummarySchema.nullable(),
  wave: visibilityLatestWaveSchema.nullable(),
  kpis: z
    .strictObject({
      unbranded_answers: nullableNumber,
      unbranded_prompts: nullableNumber,
      mention_rate: nullableNumber,
      mention_count: nullableNumber,
      cited_rate: nullableNumber,
      cited_count: nullableNumber,
    })
    .nullable(),
  engines: z.array(visibilityEngineRateSchema),
  competitors: z.array(visibilityCompetitorSchema),
  highlights: z.array(z.string()),
});

export const DIRECTORY_RESULT_SCHEMAS = {
  get_user: getUserResultSchema,
  list_teams: listTeamsResultSchema,
  get_team: getTeamResultSchema,
  list_profiles: listProfilesResultSchema,
  list_profile_orders: listProfileOrdersResultSchema,
  get_order: getOrderResultSchema,
  list_campaigns: listCampaignsResultSchema,
  get_campaign: getCampaignResultSchema,
  list_campaign_articles: listCampaignArticlesResultSchema,
  get_campaign_article_status: getCampaignArticleStatusResultSchema,
  get_visibility_panel_state: getVisibilityPanelStateResultSchema,
  get_visibility_overview: getVisibilityOverviewResultSchema,
} as const satisfies Record<DirectoryToolName, DirectoryResultSchema>;

export type GetUserResult = z.infer<typeof getUserResultSchema>;
export type ListTeamsResult = z.infer<typeof listTeamsResultSchema>;
export type GetTeamResult = z.infer<typeof getTeamResultSchema>;
export type ListProfilesResult = z.infer<typeof listProfilesResultSchema>;
export type ListProfileOrdersResult = z.infer<typeof listProfileOrdersResultSchema>;
export type GetOrderResult = z.infer<typeof getOrderResultSchema>;
export type ListCampaignsResult = z.infer<typeof listCampaignsResultSchema>;
export type GetCampaignResult = z.infer<typeof getCampaignResultSchema>;
export type ListCampaignArticlesResult = z.infer<typeof listCampaignArticlesResultSchema>;
export type GetCampaignArticleStatusResult = z.infer<typeof getCampaignArticleStatusResultSchema>;
export type GetVisibilityPanelStateResult = z.infer<typeof getVisibilityPanelStateResultSchema>;
export type GetVisibilityOverviewResult = z.infer<typeof getVisibilityOverviewResultSchema>;
