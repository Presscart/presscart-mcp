import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';

import { withMediaListAccessGuidance } from '../utils/media-list-access.js';
import { normalizePriceFields } from '../utils/price-fields.js';
import { appendQueryFilters } from '../utils/query-filters.js';
import { sanitizeSensitiveFields } from '../utils/sensitive-fields.js';
import {
  createPresscartApiClient,
  requirePermission,
  type ServerOptions,
  type ToolExtraLike,
} from '../utils/tool-context.js';
import { jsonResult } from '../utils/tool-result.js';
import { teamRoute } from '../utils/team-routes.js';
import { additiveWriteTool, readOnlyTool, updateTool } from './metadata.js';
import { CANONICAL_TOOL_OUTPUT_SCHEMAS } from './output-schemas.js';
import {
  channelTypeSchema,
  outletNicheSchema,
  paginationSchema,
  sortSchema,
  teamSlugSchema,
  uuidSchema,
} from './schemas.js';

const exampleLinkSchema = z.object({
  id: z.string().optional().describe('Existing example-link ID. Use this when updating a link.'),
  url: z.string().trim().min(1),
});

const nullableCountSchema = z.number().int().nonnegative().nullable();
const nullablePositiveIntegerSchema = z.number().int().positive().nullable();
const nullableBooleanSchema = z.boolean().nullable();
const plainTextSchema = z.string().trim().min(1).max(2000);
const plainTextListSchema = z.array(plainTextSchema).max(50);

function isOrderedRange(minimum: number | null | undefined, maximum: number | null | undefined) {
  return minimum == null || maximum == null || minimum <= maximum;
}

const submissionLifespanSchema = z
  .strictObject({
    months: nullablePositiveIntegerSchema,
    permanent: nullableBooleanSchema,
    guaranteed: nullableBooleanSchema,
  })
  .refine(value => !(value.permanent === true && value.months !== null), {
    message: 'Permanent lifespan cannot have a finite month count',
    path: ['months'],
  });

const submissionAvailabilitySchema = z.strictObject({
  on_hold: nullableBooleanSchema,
  slight_delay: nullableBooleanSchema,
});

const submissionTitleSchema = z
  .strictObject({
    min_characters: nullableCountSchema,
    max_characters: nullableCountSchema,
    no_special_symbols: nullableBooleanSchema,
    case: z.enum(['sentence', 'title', 'upper', 'lower']).nullable(),
  })
  .refine(value => isOrderedRange(value.min_characters, value.max_characters), {
    message: 'Minimum title characters cannot exceed maximum',
    path: ['max_characters'],
  });

const submissionSubtitleSchema = z
  .strictObject({
    required: nullableBooleanSchema,
    min_characters: nullableCountSchema,
    max_characters: nullableCountSchema,
  })
  .refine(value => isOrderedRange(value.min_characters, value.max_characters), {
    message: 'Minimum subtitle characters cannot exceed maximum',
    path: ['max_characters'],
  });

const submissionImagesSchema = z
  .strictObject({
    min: nullableCountSchema,
    max: nullableCountSchema,
    width: nullablePositiveIntegerSchema,
    height: nullablePositiveIntegerSchema,
    credit_required: nullableBooleanSchema,
    ai_generated_allowed: nullableBooleanSchema,
    allowed_sources: plainTextListSchema,
    stock_link_required: nullableBooleanSchema,
  })
  .refine(value => isOrderedRange(value.min, value.max), {
    message: 'Minimum image count cannot exceed maximum',
    path: ['max'],
  });

const submissionContentSchema = z
  .strictObject({
    min_words: nullableCountSchema,
    max_words: nullableCountSchema,
    max_links: nullableCountSchema,
    original_only: nullableBooleanSchema,
    ai_content_allowed: nullableBooleanSchema,
    first_person_allowed: nullableBooleanSchema,
    subheadings_required: nullableBooleanSchema,
    title: submissionTitleSchema,
    subtitle: submissionSubtitleSchema,
    images: submissionImagesSchema,
  })
  .refine(value => isOrderedRange(value.min_words, value.max_words), {
    message: 'Minimum word count cannot exceed maximum',
    path: ['max_words'],
  });

const submissionRequirementsSchema = z.strictObject({
  version: z.literal(1),
  lifespan: submissionLifespanSchema,
  availability: submissionAvailabilitySchema,
  content: submissionContentSchema,
  other_requirements: plainTextListSchema,
});

const marketplacePlacementTypeSchema = z.enum([
  'FULL_FEATURE',
  'PRESS_RELEASE',
  'MENTION',
  'QUOTE',
  'BROADCAST_TV',
  'DIGITAL_TV',
]);

const llmAeoSchema = z.enum(['YES', 'NO', 'MAYBE', 'DISCRETE']);

const PUBLICATIONS_RANGE_PAIRS = [
  ['min_price', 'max_price'],
  ['min_da', 'max_da'],
  ['min_dr', 'max_dr'],
  ['min_tat', 'max_tat'],
] as const;

const publicationsLimitSchema = z
  .number()
  .int()
  .positive()
  .max(100)
  .optional()
  .default(25)
  .describe(
    'Publications per page (defaults to 25, max 100). Start with 25 and paginate or refine filters rather than over-fetching.'
  );

const productPayloadSchema = {
  name: z.string().trim().min(1),
  description: z.string().optional().default(''),
  image: z.string().nullable().optional().default(''),
  logo: z.string().nullable().optional().default(''),
  example_screenshot: z.string().nullable().optional().default(''),
  type_id: uuidSchema.describe('Product type ID. Use list_product_types before creating a product.'),
  active: z
    .boolean()
    .describe('Set false for a draft/inactive product. Set true only when the user wants it active.'),
  requirements: z.string().optional().default(''),
  min_delivery_days: z
    .number()
    .int()
    .nonnegative()
    .nullable()
    .optional()
    .describe('Fastest turnaround in days. Ask the publisher for it.'),
  max_delivery_days: z
    .number()
    .int()
    .nonnegative()
    .nullable()
    .optional()
    .describe('Slowest turnaround in days. Ask the publisher for it.'),
  is_featured: z.boolean().optional().default(false),
  llm_aeo: z.string().nullable().optional().default(null),
  internal_cost: z
    .number()
    .nonnegative()
    .describe(
      'Your Cost in USD dollars. The marketplace Price is calculated automatically from this amount by the API; do not provide basic/pro prices, prices[], or Stripe unit_amount values.'
    ),
  outlet_channel_ids: z
    .array(uuidSchema)
    .min(1)
    .describe('Outlet channel IDs. Use list_outlet_channels before creating or updating a product.'),
  example_links: z.array(exampleLinkSchema).default([]),
};

const listProductTypesInputSchema = z.object({
  ...paginationSchema,
  ...sortSchema,
  search: z.string().trim().optional(),
  include_archived: z.boolean().optional(),
  fetch_all: z.boolean().optional(),
});

const publicationsFiltersSchema = z
  .strictObject({
    search: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe(
        'Publication name or short natural-language search (3+ chars triggers AI semantic ranking with match_probability and search_constraints). Make one concise query rather than looping variations; omit search when filtering solely by structured fields.'
      ),
    niches: z
      .array(outletNicheSchema)
      .min(1)
      .max(10)
      .optional()
      .describe('Filter by sensitive niche topic acceptance (e.g. CRYPTO, CBD, GAMBLING).'),
    include_conditional_niches: z
      .boolean()
      .optional()
      .describe('When true alongside niches, include publications marked MAYBE in addition to YES.'),
    channel_types: z
      .array(channelTypeSchema)
      .min(1)
      .max(9)
      .optional()
      .describe('Filter by distribution channel types.'),
    placement_types: z
      .array(marketplacePlacementTypeSchema)
      .min(1)
      .max(6)
      .optional()
      .describe(
        'Filter by placement types: FULL_FEATURE, PRESS_RELEASE, MENTION, QUOTE, BROADCAST_TV, DIGITAL_TV.'
      ),
    min_price: z
      .number()
      .nonnegative()
      .optional()
      .describe('Minimum placement price in USD dollars (do not divide by 100).'),
    max_price: z
      .number()
      .nonnegative()
      .optional()
      .describe('Maximum placement price in USD dollars (do not divide by 100).'),
    min_da: z
      .number()
      .int()
      .min(0)
      .max(100)
      .optional()
      .describe('Minimum Moz Domain Authority (DA) score.'),
    max_da: z
      .number()
      .int()
      .min(0)
      .max(100)
      .optional()
      .describe('Maximum Moz Domain Authority (DA) score.'),
    min_dr: z
      .number()
      .int()
      .min(0)
      .max(100)
      .optional()
      .describe('Minimum Ahrefs Domain Rating (DR) score.'),
    max_dr: z
      .number()
      .int()
      .min(0)
      .max(100)
      .optional()
      .describe('Maximum Ahrefs Domain Rating (DR) score.'),
    min_monthly_visits: z
      .number()
      .int()
      .min(0)
      .max(2_147_483_647)
      .optional()
      .describe('Minimum monthly visits.'),
    min_tat: z
      .number()
      .int()
      .nonnegative()
      .max(2_147_483_647)
      .optional()
      .describe('Minimum turnaround/delivery time in days.'),
    max_tat: z
      .number()
      .int()
      .nonnegative()
      .max(2_147_483_647)
      .optional()
      .describe('Maximum turnaround/delivery time in days.'),
    tags: z
      .array(z.string().trim().min(1))
      .min(1)
      .max(100)
      .optional()
      .describe('Filter by topic tag names (look up via list_tags with category=TOPIC).'),
    audience_tags: z
      .array(z.string().trim().min(1))
      .min(1)
      .max(100)
      .optional()
      .describe('Filter by audience tag names (look up via list_tags with category=AUDIENCE).'),
    disclaimer_ids: z
      .array(uuidSchema)
      .min(1)
      .max(100)
      .optional()
      .describe('Filter by disclaimer UUIDs (look up via list_disclaimers).'),
    country: z.string().trim().min(1).optional(),
    state: z.string().trim().min(1).optional(),
    city: z.string().trim().min(1).optional(),
    is_do_follow: z.boolean().optional(),
    is_indexed: z.boolean().optional(),
    llm_aeo: z
      .array(llmAeoSchema)
      .min(1)
      .max(llmAeoSchema.options.length)
      .optional()
      .describe('Filter by citable in AI search status.'),
    most_popular: z.boolean().optional(),
    new_last_60_days: z.boolean().optional(),
    product_ids: z
      .array(uuidSchema)
      .min(1)
      .max(100)
      .optional()
      .describe('Filter to publications offering specific product UUIDs.'),
    outlet_ids: z
      .array(uuidSchema)
      .min(1)
      .max(50)
      .optional()
      .describe('Filter to up to 50 specific publication (outlet) UUIDs.'),
  })
  .superRefine((filters, ctx) => {
    for (const [minKey, maxKey] of PUBLICATIONS_RANGE_PAIRS) {
      if (!isOrderedRange(filters[minKey], filters[maxKey])) {
        ctx.addIssue({
          code: 'custom',
          message: `${minKey} cannot exceed ${maxKey}`,
          path: [maxKey],
        });
      }
    }
  })
  .optional();

const listPublicationsInputSchema = z.strictObject({
  team_slug: teamSlugSchema,
  limit: publicationsLimitSchema,
  page: z.number().int().positive().max(10_000).optional(),
  sort_by: z
    .enum([
      'price',
      'domain_authority',
      'domain_ranking',
      'monthly_visits',
      'created_at',
      'name',
      'order_count',
    ])
    .optional()
    .describe(
      'Field to sort publications by (defaults to domain_authority desc, or relevance first when search is set).'
    ),
  order_by: sortSchema.order_by,
  filters: publicationsFiltersSchema,
});

const listAddOnsInputSchema = z.object({
  team_slug: teamSlugSchema,
  ...paginationSchema,
  ...sortSchema,
  search: z.string().trim().optional(),
  include_archived: z.boolean().optional(),
});

const listCountriesInputSchema = z.object({
  team_slug: teamSlugSchema,
});

const listStatesInputSchema = z.object({
  team_slug: teamSlugSchema,
  country: z.string().trim().optional(),
});

const listCitiesInputSchema = z.object({
  team_slug: teamSlugSchema,
  country: z.string().trim().optional(),
  state: z.string().trim().optional(),
});

const getPublicationInputSchema = z.strictObject({
  team_slug: teamSlugSchema,
  outlet_id: uuidSchema,
});

const listProductsInputSchema = z.object({
  team_slug: teamSlugSchema,
  outlet_id: uuidSchema,
  ...paginationSchema,
  ...sortSchema,
  include_archived: z.boolean().optional(),
  fetch_all: z.boolean().optional(),
});

const getProductInputSchema = z.object({
  team_slug: teamSlugSchema,
  product_id: uuidSchema,
  include_outlets: z.boolean().optional(),
  include_prices: z.boolean().optional(),
});

const createProductInputSchema = z.object({
  team_slug: teamSlugSchema,
  ...productPayloadSchema,
});

const updateProductInputSchema = z.object({
  team_slug: teamSlugSchema,
  product_id: uuidSchema,
  name: z.string().trim().min(1).optional(),
  description: z.string().nullable().optional(),
  image: z.string().nullable().optional(),
  logo: z.string().nullable().optional(),
  example_screenshot: z.string().nullable().optional(),
  type_id: uuidSchema
    .optional()
    .describe('Product type ID. Use list_product_types to look up valid IDs.'),
  active: z
    .boolean()
    .optional()
    .describe('Set false for a draft/inactive product. Set true only when the user wants it active.'),
  requirements: z.string().nullable().optional(),
  submission_requirements: submissionRequirementsSchema
    .nullable()
    .optional()
    .describe(
      'Structured v1 submission requirements. Omit to keep unchanged, or pass null to clear.'
    ),
  min_delivery_days: z
    .number()
    .int()
    .nonnegative()
    .nullable()
    .optional()
    .describe(
      'Fastest turnaround in days (0 or more). When setting a numeric value, provide max_delivery_days together (or pass max_delivery_days=null for an open upper bound) so the saved delivery range cannot become inverted. Omit both to keep unchanged, or pass null to clear.'
    ),
  max_delivery_days: z
    .number()
    .int()
    .nonnegative()
    .nullable()
    .optional()
    .describe(
      'Slowest turnaround in days (0 or more). When setting a numeric value, provide min_delivery_days together (or pass min_delivery_days=null for an open lower bound) so the saved delivery range cannot become inverted. Omit both to keep unchanged, or pass null to clear.'
    ),
  is_featured: z.boolean().optional(),
  llm_aeo: llmAeoSchema.nullable().optional(),
  internal_cost: z
    .number()
    .finite()
    .nonnegative()
    .optional()
    .describe(
      'Your Cost in USD dollars (non-negative number; cannot be null). The marketplace Price is calculated automatically from this amount by the API; do not provide basic/pro prices, prices[], or Stripe unit_amount values. Omit to keep existing pricing unchanged.'
    ),
  outlet_channel_ids: z
    .array(uuidSchema)
    .optional()
    .describe('Outlet channel IDs. Use list_outlet_channels before updating linked channels.'),
  example_links: z
    .array(exampleLinkSchema)
    .optional()
    .describe('Replacement list of example links ({ id?, url }). Omit to keep existing links unchanged.'),
});

const setProductActiveInputSchema = z.object({
  team_slug: teamSlugSchema,
  product_id: uuidSchema,
  active: z.boolean(),
});

export function registerProductTools(server: McpServer, options: ServerOptions) {
  server.registerTool(
    'list_product_types',
    {
      title: 'List Product Types',
      description:
        'List product types that can be used when creating publisher-owned products. Call this before create_product when the user does not know the product type ID.',
      inputSchema: listProductTypesInputSchema,
      outputSchema: CANONICAL_TOOL_OUTPUT_SCHEMAS.list_product_types,
      annotations: readOnlyTool,
    },
    async (input, extra) => {
      requirePermission(extra, options, 'products.lists');
      const api = createPresscartApiClient(extra, options);
      const response = await api.get('/product-types', input);
      return jsonResult(response);
    }
  );

  server.registerTool(
    'list_publications',
    {
      title: 'List Publications',
      description:
        'List buyer marketplace publications (outlets) available for paid placements, with nested purchasable placements[] (including product_id, price in USD dollars, and optional basic_price regular price when pro-discounted). Use this for marketplace discovery and purchase planning, not for managing publisher-owned outlets or products. Start with the default limit=25 and paginate or refine filters rather than over-fetching. Prefer structured filters (tags, audience_tags, niches, channel_types, placement_types, min_price/max_price, min_da/max_da, min_dr/max_dr, min_monthly_visits, min_tat/max_tat, disclaimer_ids, country/state/city, is_do_follow, is_indexed, llm_aeo) without search when browsing by criteria; when using search (3+ chars triggers AI semantic ranking), make one concise query rather than looping variations. Call get_publication only for shortlisted outlet_ids before final recommendations or ordering. If the user is planning to buy and wants Presscart internal writers to write the article, call list_add_ons before create_order so you can recommend a writing add-on. All prices (placements[].price, placements[].basic_price, and min_price/max_price filters) are Presscart USD dollar amounts, not Stripe cents; do not divide by 100 or round as cents. Requires media list access: a 403 here can mean the team lacks media-list access (for agency teams, usually an unaccepted media-list NDA) or lacks permissions. Follow the 403 error guidance, or call get_team proactively to check has_media_list_access and relay media_list_access_guidance when false instead of retrying.',
      inputSchema: listPublicationsInputSchema,
      outputSchema: CANONICAL_TOOL_OUTPUT_SCHEMAS.list_publications,
      annotations: readOnlyTool,
    },
    async (input, extra) => {
      requirePermission(extra, options, 'products.lists');
      const api = createPresscartApiClient(extra, options);
      const { team_slug, filters, ...params } = input;
      const query = appendQueryFilters({ ...params, limit: input.limit ?? 25 }, filters);
      const response = await withMediaListAccessGuidance(
        () => api.get(teamRoute(team_slug, '/outlets/marketplace'), query),
        { api, teamSlug: team_slug, runtimeEnv: options.runtimeEnv }
      );
      return jsonResult(sanitizeSensitiveFields(response, { stripMarketplacePrivateFields: true }));
    }
  );

  server.registerTool(
    'list_add_ons',
    {
      title: 'List Add-ons',
      description:
        'List purchasable Presscart add-ons for a team using the same add-on catalog shown in the publication details modal. Use before create_order when the user wants Presscart internal writers to write the article, asks for writing support, or asks what add-ons are available. Also explain the no-writer option: the user can self-submit their own story for $0 add-on cost, but they must write it themselves according to Presscart editorial guidelines and the selected publisher/publication requirements. Prices are returned as prices[].price in the listed currency, with prices[].display_price formatted for display. These are Presscart currency amounts, not Stripe unit_amount cent values; do not divide by 100 or round as cents.',
      inputSchema: listAddOnsInputSchema,
      outputSchema: CANONICAL_TOOL_OUTPUT_SCHEMAS.list_add_ons,
      annotations: readOnlyTool,
    },
    async (input, extra) => {
      requirePermission(extra, options, 'products.lists');
      const api = createPresscartApiClient(extra, options);
      const { team_slug, ...query } = input;
      const response = await api.get(teamRoute(team_slug, '/products'), {
        ...query,
        type: 'add-ons',
      });
      return jsonResult(normalizePriceFields(response));
    }
  );

  server.registerTool(
    'list_countries',
    {
      title: 'List Countries',
      description:
        'List country values that currently have visible buyer marketplace publications. Use this before list_publications when the user wants to filter publications by location or asks what countries are available.',
      inputSchema: listCountriesInputSchema,
      outputSchema: CANONICAL_TOOL_OUTPUT_SCHEMAS.list_countries,
      annotations: readOnlyTool,
    },
    async (input, extra) => {
      requirePermission(extra, options, 'products.lists');
      const response = await fetchMarketplaceLocations(extra, options, input.team_slug, {});
      return jsonResult({ countries: response.countries });
    }
  );

  server.registerTool(
    'list_states',
    {
      title: 'List States',
      description:
        'List state or region values that currently have visible buyer marketplace publications. Pass country when the user has selected one, then use the returned state values as filters for list_publications.',
      inputSchema: listStatesInputSchema,
      outputSchema: CANONICAL_TOOL_OUTPUT_SCHEMAS.list_states,
      annotations: readOnlyTool,
    },
    async (input, extra) => {
      requirePermission(extra, options, 'products.lists');
      const { team_slug, ...query } = input;
      const response = await fetchMarketplaceLocations(extra, options, team_slug, query);
      return jsonResult({ states: response.states });
    }
  );

  server.registerTool(
    'list_cities',
    {
      title: 'List Cities',
      description:
        'List city values that currently have visible buyer marketplace publications. Pass country and state when known, then use the returned city values as filters for list_publications.',
      inputSchema: listCitiesInputSchema,
      outputSchema: CANONICAL_TOOL_OUTPUT_SCHEMAS.list_cities,
      annotations: readOnlyTool,
    },
    async (input, extra) => {
      requirePermission(extra, options, 'products.lists');
      const { team_slug, ...query } = input;
      const response = await fetchMarketplaceLocations(extra, options, team_slug, query);
      return jsonResult({ cities: response.cities });
    }
  );

  server.registerTool(
    'get_publication',
    {
      title: 'Get Publication',
      description:
        'Fetch one buyer marketplace publication by outlet_id UUID along with all its purchasable placements (products[]). Returns full publication metrics (domain_authority, domain_ranking, monthly_visits, ai_citations_*, median_publish_days, median_publish_sample_size, us_search_visits, ai_crawlers_*, referring_domains, spam_score, domain_registered_year, is_indexed and *_checked_at timestamps), editorial_requirements, niches, channels, and per-placement product_id, prices, submission_requirements, files, and add_ons. Use this for shortlisted outlet_ids from list_publications, especially before final recommendations or create_order; do not call this for every search result. Price fields are returned as prices[].price in USD, with prices[].display_price formatted for display. These are Presscart currency amounts in USD dollars, not Stripe unit_amount cent values; do not divide by 100 or round as cents. Use default_price, or the prices[] item with is_default_price=true, unless the user explicitly asks for a specific tier such as basic. Requires media list access: a 403 here can mean the team lacks media-list access (for agency teams, usually an unaccepted media-list NDA) or lacks permissions. Follow the 403 error guidance, or call get_team proactively to check has_media_list_access and relay media_list_access_guidance when false instead of retrying.',
      inputSchema: getPublicationInputSchema,
      outputSchema: CANONICAL_TOOL_OUTPUT_SCHEMAS.get_publication,
      annotations: readOnlyTool,
    },
    async (input, extra) => {
      requirePermission(extra, options, 'products.read');
      const api = createPresscartApiClient(extra, options);
      const response = await withMediaListAccessGuidance(
        () => api.get(teamRoute(input.team_slug, `/outlets/marketplace/${input.outlet_id}/products`)),
        { api, teamSlug: input.team_slug, runtimeEnv: options.runtimeEnv }
      );
      return jsonResult(
        sanitizeSensitiveFields(normalizePriceFields(response), {
          stripMarketplacePrivateFields: true,
        })
      );
    }
  );

  server.registerTool(
    'list_products',
    {
      title: 'List Products',
      description:
        'List publisher-owned products under one outlet. Use list_outlets or get_outlet first to choose the outlet_id. This is for managing products owned by the selected publisher team, not buyer marketplace discovery.',
      inputSchema: listProductsInputSchema,
      outputSchema: CANONICAL_TOOL_OUTPUT_SCHEMAS.list_products,
      annotations: readOnlyTool,
    },
    async (input, extra) => {
      requirePermission(extra, options, 'products.lists');
      const api = createPresscartApiClient(extra, options);
      const { team_slug, outlet_id, ...query } = input;
      const response = await api.get(
        teamRoute(team_slug, `/products/listings/outlets/${outlet_id}`),
        query
      );
      return jsonResult(normalizePriceFields(response));
    }
  );

  server.registerTool(
    'get_product',
    {
      title: 'Get Product',
      description:
        'Fetch one publisher-owned product by UUID. Use this before update_product when you need to inspect existing fields, example_links, or submission_requirements before making targeted partial updates. Price fields are returned as prices[].price in the listed currency, with prices[].display_price formatted for display. These are Presscart currency amounts, not Stripe unit_amount cent values; do not divide by 100 or round as cents.',
      inputSchema: getProductInputSchema,
      outputSchema: CANONICAL_TOOL_OUTPUT_SCHEMAS.get_product,
      annotations: readOnlyTool,
    },
    async (input, extra) => {
      requirePermission(extra, options, 'products.read');
      const api = createPresscartApiClient(extra, options);
      const { team_slug, product_id, ...query } = input;
      const response = await api.get(teamRoute(team_slug, `/products/listings/${product_id}`), query);
      return jsonResult(normalizePriceFields(response));
    }
  );

  server.registerTool(
    'create_product',
    {
      title: 'Create Product',
      description:
        'Create a publisher-owned product under the selected team. Use list_product_types for type_id and list_outlet_channels for outlet_channel_ids before calling this tool. Provide internal_cost as the publisher Your Cost in USD dollars only; the API automatically calculates marketplace Price and Pro Price. Do not send prices[], unit_amount, or Stripe-style cent amounts. Set active=false unless the user explicitly wants the product active. Ask the publisher for the turnaround and send both min_delivery_days and max_delivery_days; without them the listing shows no delivery time.',
      inputSchema: createProductInputSchema,
      outputSchema: CANONICAL_TOOL_OUTPUT_SCHEMAS.create_product,
      annotations: additiveWriteTool,
    },
    async (input, extra) => {
      requirePermission(extra, options, 'products.create');
      const api = createPresscartApiClient(extra, options);
      const { team_slug, ...body } = input;
      // The create route requires both delivery-day keys but accepts null, so a missing value is sent as null.
      const response = await api.post(teamRoute(team_slug, '/products/listings'), {
        ...body,
        min_delivery_days: body.min_delivery_days ?? null,
        max_delivery_days: body.max_delivery_days ?? null,
      });
      return jsonResult(normalizePriceFields(response));
    }
  );

  server.registerTool(
    'update_product',
    {
      title: 'Update Product',
      description:
        'Partially update a publisher-owned product (PATCH). Send only the fields you want to change; omitted fields remain unchanged. Pass null to clear nullable fields such as description, requirements, submission_requirements, or delivery days. When setting a numeric turnaround bound, provide both min_delivery_days and max_delivery_days together (or pass null for an open bound) so the saved delivery range cannot become inverted. Provide internal_cost as the publisher Your Cost in USD dollars only (non-negative number; cannot be null); the API automatically calculates marketplace Price and Pro Price. Do not send prices[], unit_amount, or Stripe-style cent amounts. Call get_product first when replacing example_links or submission_requirements so existing items you want to keep are preserved.',
      inputSchema: updateProductInputSchema,
      outputSchema: CANONICAL_TOOL_OUTPUT_SCHEMAS.update_product,
      annotations: updateTool,
    },
    async (input, extra) => {
      requirePermission(extra, options, 'products.update');
      const { team_slug, product_id, ...fields } = input;
      const body = Object.fromEntries(
        Object.entries(fields).filter(([, value]) => value !== undefined)
      );

      if (Object.keys(body).length === 0) {
        throw new Error(
          'At least one editable product field is required. Provide only the fields you want to change.'
        );
      }

      if (
        (typeof input.min_delivery_days === 'number' && input.max_delivery_days === undefined) ||
        (typeof input.max_delivery_days === 'number' && input.min_delivery_days === undefined)
      ) {
        throw new Error(
          'Provide both min_delivery_days and max_delivery_days together when setting a numeric turnaround bound (or pass null for an open bound) so the saved delivery range cannot become inverted.'
        );
      }

      if (
        typeof input.min_delivery_days === 'number' &&
        typeof input.max_delivery_days === 'number' &&
        input.min_delivery_days > input.max_delivery_days
      ) {
        throw new Error('min_delivery_days cannot exceed max_delivery_days.');
      }

      const api = createPresscartApiClient(extra, options);
      const response = await api.patch(
        teamRoute(team_slug, `/products/listings/${product_id}`),
        body
      );
      return jsonResult(normalizePriceFields(response));
    }
  );

  server.registerTool(
    'set_product_active',
    {
      title: 'Set Product Active',
      description:
        'Switch a publisher-owned product on (active=true) or off (active=false) without sending the full product payload. A product only goes active when it is linked to at least one outlet and every linked outlet is ACTIVE; otherwise the API keeps it inactive. Report the returned active value. If it is false after asking for true, check the product: with no linked outlet, the publisher needs to link one; otherwise a linked outlet still needs approval.',
      inputSchema: setProductActiveInputSchema,
      outputSchema: CANONICAL_TOOL_OUTPUT_SCHEMAS.set_product_active,
      annotations: updateTool,
    },
    async (input, extra) => {
      requirePermission(extra, options, 'products.update');
      const api = createPresscartApiClient(extra, options);
      const response = await api.patch(
        teamRoute(input.team_slug, `/products/${input.product_id}/status`),
        { active: input.active }
      );
      return jsonResult(response);
    }
  );
}

type MarketplaceLocationsResponse = {
  countries: string[];
  states: string[];
  cities: string[];
};

async function fetchMarketplaceLocations(
  extra: ToolExtraLike | undefined,
  options: ServerOptions,
  teamSlug: string,
  query: { country?: string; state?: string }
): Promise<MarketplaceLocationsResponse> {
  const api = createPresscartApiClient(extra, options);
  return api.get<MarketplaceLocationsResponse>(
    teamRoute(teamSlug, '/marketplace/locations'),
    query
  );
}
