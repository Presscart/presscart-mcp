import { z } from 'zod';

/**
 * Reusable Zod v4 `z.looseObject(...)` output schemas for all 98 canonical `/mcp` tools.
 *
 * Upstream-passthrough schemas keep non-structural fields optional/nullish inside loose objects
 * while requiring known envelope and union-discriminator fields (`records`, `users`, `id`,
 * `approval_id`, `status`) so:
 * - additive backend fields never break validation,
 * - optional/nullable fields and `jsonResult` `{ value: ... }` empty/scalar envelopes pass cleanly,
 * - envelope and union-discriminator mismatches fail validation instead of silently passing, and
 * - every schema converts cleanly to Draft 2020-12 JSON Schema across both MCP `2026-07-28` and
 *   `2025-11-25` wire codecs.
 */

const numericAmountSchema = z.union([z.number(), z.string()]);
const PENDING_APPROVAL_STATUS_PATTERN =
  /^\s*[Pp][Ee][Nn][Dd][Ii][Nn][Gg]_[Aa][Pp][Pp][Rr][Oo][Vv][Aa][Ll]\s*$/;

export const entityOutputSchema = z.looseObject({});

export const mutationResultOutputSchema = z.looseObject({});

export const paginatedListOutputSchema = z.looseObject({
  records: z.array(z.unknown()).optional(),
  total_records: z.number().nullish(),
  page: z.number().nullish(),
  current_page: z.number().nullish(),
  next_page: z.number().nullish(),
  previous_page: z.number().nullish(),
  total_pages: z.number().nullish(),
});

export const recordsArrayOutputSchema = z.looseObject({
  records: z.array(z.unknown()),
});

export const recordsListOutputSchema = recordsArrayOutputSchema;

export const getUserOutputSchema = z.looseObject({
  id: z.string().optional(),
  name: z.string().optional(),
  email: z.email().optional(),
  team_id: z.guid().optional(),
  token_type: z.string().optional(),
  pro_pricing_enabled: z.boolean().optional(),
});

export const getTeamOutputSchema = z.looseObject({
  name: z.string().nullish(),
  type: z.string().nullish(),
  billing_email: z.string().nullish(),
  contact_email: z.string().nullish(),
  has_media_list_access: z
    .boolean()
    .optional()
    .describe(
      'Whether the team can use the marketplace tools (list_publications, get_publication). False means those tools answer 403 until a human unlocks access in Presscart.'
    ),
  media_list_access_guidance: z
    .string()
    .optional()
    .describe(
      'Present only when has_media_list_access is false: what the user must do in Presscart to unlock the marketplace.'
    ),
});

export const becomePublisherOutputSchema = z.looseObject({
  team: z.looseObject({}).nullish(),
  redirect_url: z.string().nullish(),
  requires_reauth_for_publisher_tools: z.boolean().nullish(),
  next_step: z.string().nullish(),
});

export const completeOnboardingOutputSchema = z.looseObject({
  team_slug: z.string().nullish(),
  profile_id: z.string().nullish(),
  message: z.string().nullish(),
});

export const createProfileOutputSchema = z.looseObject({
  id: z.string().nullish(),
  team_id: z.string().nullish(),
  name: z.string().nullish(),
  website_url: z.string().nullish(),
  overview: z.string().nullish(),
  products_and_services: z.string().nullish(),
  key_achievements: z.array(z.string()).nullish(),
  unique_value_propositions: z.array(z.string()).nullish(),
  industry: z.array(z.string()).nullish(),
  target_audience: z.array(z.string()).nullish(),
  created_at: z.string().nullish(),
  updated_at: z.string().nullish(),
});

export const countriesListOutputSchema = z.looseObject({
  countries: z.array(z.string()).nullish(),
});

export const statesListOutputSchema = z.looseObject({
  states: z.array(z.string()).nullish(),
});

export const citiesListOutputSchema = z.looseObject({
  cities: z.array(z.string()).nullish(),
});

export const orderCheckoutResultOutputSchema = z.looseObject({
  id: z.string().min(1),
  reference_number: z.string().nullish(),
  status: z.string().nullish(),
  payment_status: z.string().nullish(),
  subtotal: numericAmountSchema.nullish(),
  discount: numericAmountSchema.nullish(),
  processing_fee: numericAmountSchema.nullish(),
  credits_applied: numericAmountSchema.nullish(),
  total: numericAmountSchema.nullish(),
  checkout_link: z.string().nullish(),
});

export const orderPendingApprovalOutputSchema = z.looseObject({
  status: z.string().regex(PENDING_APPROVAL_STATUS_PATTERN),
  approval_id: z.string().min(1),
  amount: numericAmountSchema.nullish(),
  monthly_cap: numericAmountSchema.nullish(),
  spent_this_month: numericAmountSchema.nullish(),
  expires_at: z.string().nullish(),
  message: z.string().nullish(),
});

export const orderCheckoutOutputSchema = z.union([
  orderCheckoutResultOutputSchema,
  orderPendingApprovalOutputSchema,
]);

export const quoteOrderOutputSchema = z.looseObject({
  line_items: z.array(z.unknown()).nullish(),
  subtotal: numericAmountSchema.nullish(),
  discount: numericAmountSchema.nullish(),
  credits_applied: numericAmountSchema.nullish(),
  processing_fee: numericAmountSchema.nullish(),
  total: numericAmountSchema.nullish(),
  requires_approval: z.boolean().nullish(),
  payment_status: z.string().nullish(),
  quoted_at: z.string().nullish(),
  is_estimate: z.boolean().nullish(),
});

export const getOrderOutputSchema = z.looseObject({
  id: z.string().nullish(),
  reference_number: z.string().nullish(),
  status: z.string().nullish(),
  payment_status: z.string().nullish(),
  checkout_link: z.string().nullish(),
  line_items: z.array(z.unknown()).nullish(),
  swaps: z.array(z.unknown()).nullish(),
});

export const orderApprovalOutputSchema = z.looseObject({
  approval_id: z.string().nullish(),
  status: z.string().nullish(),
  order_reference: z.string().nullish(),
});

export const teamCreditsOutputSchema = z.looseObject({
  balance: z.number().nullish(),
  available: z.number().nullish(),
  held: z.number().nullish(),
  spent: z.number().nullish(),
  net: z.number().nullish(),
  funded_cash: z.number().nullish(),
  promotional: z.number().nullish(),
  bonus: z.number().nullish(),
  other: z.number().nullish(),
  promotional_expires_at: z.string().nullish(),
  promotional_expiring_amount: z.number().nullish(),
});

export const teamFundingOutputSchema = z.looseObject({
  funding_enabled: z.boolean().nullish(),
  currency: z.string().nullish(),
  min_amount: z.number().nullish(),
  max_amount: z.number().nullish(),
  preset_amounts: z.array(z.unknown()).nullish(),
  processing_fee_percent: z.number().nullish(),
  offer: z.looseObject({}).nullish(),
  processing_purchases: z.array(z.unknown()).nullish(),
  processing_order_holds: z.array(z.unknown()).nullish(),
  packs: z.array(z.unknown()).nullish(),
});

export const publisherScoreboardOutputSchema = z.looseObject({
  generated_at: z.string().nullish(),
  period: z.looseObject({}).nullish(),
  fulfillment: z.looseObject({}).nullish(),
  payables: z
    .looseObject({
      currency: z.string().nullish(),
      earned_in_period_minor: z.number().nullish(),
      owed_balance_minor: z.number().nullish(),
      paid_in_period_minor: z.number().nullish(),
    })
    .nullish(),
  alarms: z.array(z.unknown()).nullish(),
});

export const outletStatisticsOutputSchema = z.looseObject({
  total_records: z.number().nullish(),
  status_counts: z.record(z.string(), numericAmountSchema).nullish(),
});

export const outletPublishingScheduleOutputSchema = z.looseObject({
  hold_ability: z.enum(['set_time', 'day_only', 'cannot_hold']).nullable(),
  time_zone: z.string().nullable(),
  weekly_days_off: z.array(z.number().int().min(0).max(6)),
  dates_off: z.array(z.string().regex(/^\d{4}-\d{2}-\d{2}$/)),
});

export const outletAuthorizationOutputSchema = z.looseObject({
  submitted: z.boolean().nullish(),
  status: z.string().nullish(),
  review_notes: z.string().nullish(),
  next_step: z.string().nullish(),
});

export const publisherAgreementStatusOutputSchema = z.looseObject({
  agreement_name: z.string().nullable(),
  status: z.enum(['accepted', 'unsigned', 'unknown']),
  is_accepted: z.boolean().nullable(),
  accepted_at: z.string().nullable(),
  signed_at: z.string().nullable(),
  signed_via: z.enum(['in_app', 'recorded_by_presscart']).nullable(),
  agreement_page_url: z.string(),
  signature_check: z.enum(['complete', 'incomplete']),
  next_step: z.string().nullable(),
});

export const publisherOnboardingStatusOutputSchema = z.looseObject({
  team: z.looseObject({
    id: z.string().nullable(),
    slug: z.string(),
    name: z.string().nullable(),
  }),
  is_publisher: z.boolean(),
  application_status: z.enum(['approved', 'pending', 'not_applied']),
  applied_at: z.string().nullable(),
  publisher_pending_outlet_cap: z.number().nullable(),
  agreement: publisherAgreementStatusOutputSchema,
  outlets: z
    .looseObject({
      total_records: z.number(),
      status_counts: z.record(z.string(), z.number()),
    })
    .nullable(),
  incomplete_checks: z.array(z.string()),
  next_step: z.string(),
});

export const complianceCheckOutputSchema = z.looseObject({
  state: z.string().nullish(),
  document: z.string().nullish(),
  document_source: z.string().nullish(),
  document_name: z.string().nullish(),
  check_id: z.string().nullish(),
  score: z.number().nullish(),
  ai_percentage: z.number().nullish(),
  outcome: z
    .looseObject({
      verdict: z.string().optional(),
      score: z.number().nullish(),
      failed_rule_count: z.number().int().nonnegative().optional(),
      blocking_niche_count: z.number().int().nonnegative().optional(),
      is_under_pass_mark: z.boolean().optional(),
    })
    .nullish(),
  next_allowed_at: z.string().nullish(),
  progress: z
    .looseObject({
      checked: z.number().int().nonnegative().optional(),
      total: z.number().int().nonnegative().optional(),
    })
    .nullish(),
  review_request: z.looseObject({}).nullish(),
});

export const campaignArticleStatusOutputSchema = z.looseObject({
  records: z.array(
    z.looseObject({
      name: z.string().nullish(),
      prefix: z.string().nullish(),
      id: z.string().nullish(),
      count: numericAmountSchema.nullish(),
    })
  ),
});

export const commentMentionSuggestionsOutputSchema = z.looseObject({
  users: z.array(
    z.looseObject({
      id: z.string().nullish(),
      first_name: z.string().nullish(),
      last_name: z.string().nullish(),
      role: z.string().nullish(),
      is_publisher: z.boolean().nullish(),
    })
  ),
});

export const listCampaignArticlesOutputSchema = z.looseObject({
  records: z.array(z.unknown()).optional(),
  total_records: z.number().nullish(),
  next_step: z.string().optional(),
  article_queue: z.array(z.unknown()).optional(),
  status_counts: z.record(z.string(), z.number()).optional(),
  recommended_article_id: z.string().nullish(),
});

export const addOrderItemsToCampaignOutputSchema = z.looseObject({
  campaign_id: z.guid(),
  campaign_ids: z.array(z.guid()).min(1).optional(),
  message: z.string().optional(),
  next_step: z.string().optional(),
  article_queue_available: z.boolean().optional(),
  article_queue_error: z.string().optional(),
  article_queue: z.array(z.unknown()).optional(),
  status_counts: z.record(z.string(), z.number().int().nonnegative()).optional(),
  recommended_article_id: z.guid().nullable().optional(),
});

export const articleDetailOutputSchema = z.looseObject({
  id: z.string().nullish(),
  name: z.string().nullish(),
  article_page_url: z.string().nullish(),
  live_url: z.string().nullish(),
});

export const questionnaireTemplatesOutputSchema = z.looseObject({
  templates: z.array(
    z.looseObject({
      type: z.enum(['business', 'individual']),
      title: z.string(),
      file_name: z.string(),
      download_url: z.string(),
      description: z.string(),
    })
  ),
  next_step: z.string(),
});

export const publicationDetailOutputSchema = z.looseObject({
  outlet: z
    .looseObject({
      outlet_id: z.string().nullish(),
      is_premium_locked: z.boolean().nullish(),
    })
    .nullish(),
  products: z.array(z.unknown()).nullish(),
});

const visibilityCatalogMatchOutputSchema = z.looseObject({
  outlet_id: z.string().nullish(),
  outlet_slug: z.string().nullish(),
  name: z.string().nullish(),
  starting_price_cents: z.number().nullish(),
  turnaround_days: z.number().nullish(),
  discover_url: z.string().nullish(),
});

const visibilityGapOutputSchema = z.looseObject({
  registrable_domain: z.string().nullish(),
  catalog_match: visibilityCatalogMatchOutputSchema.nullish(),
  action_state: z.string().nullish(),
});

export const visibilityPanelStateOutputSchema = z.looseObject({
  panels: z.array(z.unknown()),
  deck_count: z.number().nullish(),
});

export const visibilityGapsOutputSchema = z.looseObject({
  panel_id: z.string().nullish(),
  wave_id: z.string().nullish(),
  source: z.string().nullish(),
  gaps: z.array(visibilityGapOutputSchema),
});

export const visibilityCitationsOutputSchema = z.looseObject({
  wave_id: z.string().nullish(),
  view: z.string().nullish(),
  domains: z.array(z.unknown()).optional(),
  urls: z.array(z.unknown()).optional(),
  gaps: z.array(visibilityGapOutputSchema).nullish(),
});

export const suggestVisibilityPromptsOutputSchema = z.looseObject({
  domain: z.string().nullish(),
  brand_name: z.string().nullish(),
  competitors: z.array(z.string()).nullish(),
  prompts: z.array(z.unknown()).nullish(),
  limits: z.looseObject({}).nullish(),
  free_tier_limits: z.looseObject({}).nullish(),
  needs_context: z.boolean().nullish(),
});

export const CANONICAL_TOOL_OUTPUT_SCHEMAS = Object.freeze({
  // Auth (1)
  get_user: getUserOutputSchema,

  // Teams (8)
  list_teams: paginatedListOutputSchema,
  get_team: getTeamOutputSchema,
  become_publisher: becomePublisherOutputSchema,
  complete_onboarding: completeOnboardingOutputSchema,
  list_profiles: paginatedListOutputSchema,
  get_profile: entityOutputSchema,
  create_profile: createProfileOutputSchema,
  update_profile: mutationResultOutputSchema,

  // Folders (4)
  list_folders: recordsArrayOutputSchema,
  create_folder: mutationResultOutputSchema,
  rename_folder: mutationResultOutputSchema,
  archive_folder: mutationResultOutputSchema,

  // Files (6)
  upload_files: mutationResultOutputSchema,
  list_files: paginatedListOutputSchema,
  get_file: entityOutputSchema,
  delete_file: mutationResultOutputSchema,
  move_files: mutationResultOutputSchema,
  delete_attachment: mutationResultOutputSchema,

  // Outlets (14)
  list_outlets: paginatedListOutputSchema,
  get_outlet: entityOutputSchema,
  create_outlet: mutationResultOutputSchema,
  update_outlet: mutationResultOutputSchema,
  update_outlet_niche: mutationResultOutputSchema,
  get_outlet_publishing_schedule: outletPublishingScheduleOutputSchema,
  update_outlet_publishing_schedule: outletPublishingScheduleOutputSchema,
  get_outlet_statistics: outletStatisticsOutputSchema,
  start_outlet_domain_verification: mutationResultOutputSchema,
  verify_outlet_domain: mutationResultOutputSchema,
  get_outlet_authorization: outletAuthorizationOutputSchema,
  submit_outlet_authorization: mutationResultOutputSchema,
  list_tags: paginatedListOutputSchema,
  get_publisher_scoreboard: publisherScoreboardOutputSchema,

  // Outlet Channels (5)
  list_outlet_channels: recordsArrayOutputSchema,
  create_outlet_channel: mutationResultOutputSchema,
  update_outlet_channel: mutationResultOutputSchema,
  delete_outlet_channel: mutationResultOutputSchema,
  list_disclaimers: paginatedListOutputSchema,

  // Products (12)
  list_product_types: paginatedListOutputSchema,
  list_publications: paginatedListOutputSchema,
  list_add_ons: paginatedListOutputSchema,
  list_countries: countriesListOutputSchema,
  list_states: statesListOutputSchema,
  list_cities: citiesListOutputSchema,
  get_publication: publicationDetailOutputSchema,
  list_products: paginatedListOutputSchema,
  get_product: entityOutputSchema,
  create_product: mutationResultOutputSchema,
  update_product: mutationResultOutputSchema,
  set_product_active: mutationResultOutputSchema,

  // Orders (11)
  quote_order: quoteOrderOutputSchema,
  create_order: orderCheckoutOutputSchema,
  get_order: getOrderOutputSchema,
  list_order_items: paginatedListOutputSchema,
  list_profile_orders: paginatedListOutputSchema,
  get_team_credits: teamCreditsOutputSchema,
  get_order_approval: orderApprovalOutputSchema,
  list_profile_order_items: recordsArrayOutputSchema,
  list_credit_transactions: paginatedListOutputSchema,
  get_team_funding: teamFundingOutputSchema,
  list_pending_swaps: recordsArrayOutputSchema,

  // Campaigns (9)
  create_campaign: mutationResultOutputSchema,
  list_campaigns: paginatedListOutputSchema,
  get_campaign: entityOutputSchema,
  update_campaign: mutationResultOutputSchema,
  list_campaign_articles: listCampaignArticlesOutputSchema,
  add_order_items_to_campaign: addOrderItemsToCampaignOutputSchema,
  assign_order_items_to_campaign: mutationResultOutputSchema,
  move_order_items_to_campaign: mutationResultOutputSchema,
  get_campaign_article_status: campaignArticleStatusOutputSchema,

  // Comments (7)
  list_comments: paginatedListOutputSchema,
  create_comment: mutationResultOutputSchema,
  update_comment: mutationResultOutputSchema,
  archive_comment: mutationResultOutputSchema,
  get_comment_mention_suggestions: commentMentionSuggestionsOutputSchema,
  list_comment_mentions: paginatedListOutputSchema,
  mark_comment_mentions_read: mutationResultOutputSchema,

  // Questionnaires (2)
  list_questionnaire_templates: questionnaireTemplatesOutputSchema,
  upload_campaign_questionnaire: mutationResultOutputSchema,

  // Articles (11)
  list_publisher_articles: paginatedListOutputSchema,
  get_article: articleDetailOutputSchema,
  get_article_order_line_items: entityOutputSchema,
  rename_article: mutationResultOutputSchema,
  upload_article: mutationResultOutputSchema,
  replace_article_file: mutationResultOutputSchema,
  get_article_compliance_check: complianceCheckOutputSchema,
  start_article_compliance_check: complianceCheckOutputSchema,
  request_compliance_check_review: complianceCheckOutputSchema,
  submit_article: mutationResultOutputSchema,
  request_article_writing: mutationResultOutputSchema,

  // Agreements (2)
  get_publisher_agreement_status: publisherAgreementStatusOutputSchema,
  get_publisher_onboarding_status: publisherOnboardingStatusOutputSchema,

  // AI Visibility (6)
  get_visibility_panel_state: visibilityPanelStateOutputSchema,
  get_visibility_overview: entityOutputSchema,
  get_visibility_gaps: visibilityGapsOutputSchema,
  get_visibility_citations: visibilityCitationsOutputSchema,
  suggest_visibility_prompts: suggestVisibilityPromptsOutputSchema,
  run_visibility_wave: mutationResultOutputSchema,
} as const);

export type CanonicalToolName = keyof typeof CANONICAL_TOOL_OUTPUT_SCHEMAS;
export type CanonicalToolOutputSchema = (typeof CANONICAL_TOOL_OUTPUT_SCHEMAS)[CanonicalToolName];
