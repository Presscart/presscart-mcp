import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';

import { toMarketplaceListingFilters } from '../utils/marketplace-filters.js';
import { withMediaListAccessGuidance } from '../utils/media-list-access.js';
import { normalizePriceFields } from '../utils/price-fields.js';
import { appendQueryFilters, type QueryParams } from '../utils/query-filters.js';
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
  paginationSchema,
  placementTypeSchema,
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

function isOrderedRange(minimum: number | null, maximum: number | null) {
  return minimum === null || maximum === null || minimum <= maximum;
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

const marketplaceDiscoveryLimitSchema = z
  .number()
  .int()
  .positive()
  .max(100)
  .optional()
  .default(100)
  .describe(
    'Defaults to 100. Use 100 for broad marketplace recommendation or discovery tasks; use a smaller limit only for exact lookups or narrow refinements.'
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

const productListingsFiltersSchema = z
  .object({
    search: z.string().trim().optional().describe('Search by product or outlet name'),
    status: z
      .enum([
        'DRAFT',
        'PENDING_REVIEW',
        'PENDING_AGREEMENT',
        'REJECTED',
        'ACTIVE',
        'INACTIVE',
        'ARCHIVED',
        'SUSPENDED',
      ])
      .optional()
      .describe(
        'Deprecated. The marketplace only returns ACTIVE listings, so omit this. ACTIVE is accepted and has no effect; any other value is rejected.'
      ),
    channel_type: channelTypeSchema.optional().describe('Only listings on this channel type'),
    placement_type: placementTypeSchema
      .optional()
      .describe('Only listings with this placement type'),
    is_do_follow: z.boolean().optional(),
    is_indexed: z.boolean().optional(),
    disclaimer: z
      .string()
      .optional()
      .describe(
        'Disclaimer UUID to filter by: the id from list_disclaimers, not the disclaimer name.'
      ),
    tags: z.array(z.string()).max(101).optional().describe('Filter by tag names (up to 101)'),
    turnaround_time: z
      .object({
        min: z.number().int().min(-2147483648).max(2147483647).optional().describe('Minimum delivery days (integer)'),
        max: z.number().int().min(-2147483648).max(2147483647).optional().describe('Maximum delivery days (integer)'),
      })
      .optional()
      .describe('Filter by turnaround/delivery time in days'),
    pricing: z
      .object({
        min: z.number().optional().describe('Minimum price in USD dollars'),
        max: z.number().optional().describe('Maximum price in USD dollars'),
      })
      .optional()
      .describe(
        'Filter by price range in the listed currency, compared against the basic tier price. Do not divide by 100.'
      ),
    domain_authority: z
      .object({
        min: z.number().int().min(-2147483648).max(2147483647).optional().describe('Minimum DA score (integer)'),
        max: z.number().int().min(-2147483648).max(2147483647).optional().describe('Maximum DA score (integer)'),
      })
      .optional()
      .describe(
        'Filter by domain authority score range. Only website channels have a DA score, so this also limits results to WEBSITE channels.'
      ),
    domain_ranking: z
      .object({
        min: z.number().int().min(-2147483648).max(2147483647).optional().describe('Minimum DR score (integer)'),
        max: z.number().int().min(-2147483648).max(2147483647).optional().describe('Maximum DR score (integer)'),
      })
      .optional()
      .describe(
        'Filter by domain ranking score range. Only website channels have a DR score, so this also limits results to WEBSITE channels.'
      ),
    country: z.string().optional(),
    state: z.string().optional(),
    city: z.string().optional(),
  })
  .optional();

const listProductListingsInputSchema = z.object({
  team_slug: teamSlugSchema,
  ...paginationSchema,
  limit: marketplaceDiscoveryLimitSchema,
  sort_by: z
    .enum(['name', 'created_at', 'domain_authority', 'domain_ranking'])
    .optional()
    .describe('Field to sort results by'),
  order_by: z.enum(['asc', 'desc']).optional(),
  filters: productListingsFiltersSchema,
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

const getProductListingInputSchema = z.object({
  team_slug: teamSlugSchema,
  product_id: uuidSchema,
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
  llm_aeo: z.enum(['YES', 'NO', 'MAYBE', 'DISCRETE']).nullable().optional(),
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
    'list_product_listings',
    {
      title: 'List Product Listings',
      description:
        'List buyer marketplace product listings available for purchase, including outlet details. Use this for marketplace discovery and purchase planning, not for managing publisher-owned products. For recommendation tasks, make one broad call with limit=100 and relevant filters, tags, or search terms, then call get_product_listing only for shortlisted candidates. Do not make many narrow list calls unless refining after the broad result set. If the user is planning to buy and wants Presscart internal writers to write the article, call list_add_ons before create_order so you can recommend a writing add-on. Price fields are returned as prices[].price in the listed currency, with prices[].display_price formatted for display. These are Presscart currency amounts, not Stripe unit_amount cent values; do not divide by 100 or round as cents. Use default_price, or the prices[] item with is_default_price=true, unless the user explicitly asks for a specific tier such as basic. Requires media list access: a 403 here usually means the team has not accepted the media-list NDA, so call get_team, check has_media_list_access, and relay media_list_access_guidance to the user.',
      inputSchema: listProductListingsInputSchema,
      outputSchema: CANONICAL_TOOL_OUTPUT_SCHEMAS.list_product_listings,
      annotations: readOnlyTool,
    },
    async (input, extra) => {
      requirePermission(extra, options, 'products.lists');
      const api = createPresscartApiClient(extra, options);
      const { team_slug, filters, ...params } = input;
      const query = appendQueryFilters(
        { ...(params as QueryParams), limit: input.limit ?? 100 },
        toMarketplaceListingFilters(filters)
      );
      const response = await withMediaListAccessGuidance(
        () => api.get(teamRoute(team_slug, '/products/marketplace/listings'), query),
        { api, teamSlug: team_slug, runtimeEnv: options.runtimeEnv }
      );
      return jsonResult(normalizePriceFields(response));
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
        'List country values that currently have visible buyer marketplace product listings. Use this before list_product_listings when the user wants to filter product listings by location or asks what countries are available.',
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
        'List state or region values that currently have visible buyer marketplace product listings. Pass country when the user has selected one, then use the returned state values as filters for list_product_listings.',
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
        'List city values that currently have visible buyer marketplace product listings. Pass country and state when known, then use the returned city values as filters for list_product_listings.',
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
    'get_product_listing',
    {
      title: 'Get Product Listing',
      description:
        'Fetch one buyer marketplace product listing by UUID. Use this for shortlisted listings from list_product_listings, especially before final recommendations or purchase/order actions. Do not call this for every search result. Price fields are returned as prices[].price in the listed currency, with prices[].display_price formatted for display. These are Presscart currency amounts, not Stripe unit_amount cent values; do not divide by 100 or round as cents. Use default_price, or the prices[] item with is_default_price=true, unless the user explicitly asks for a specific tier such as basic. Requires media list access: a 403 here usually means the team has not accepted the media-list NDA, so call get_team, check has_media_list_access, and relay media_list_access_guidance to the user.',
      inputSchema: getProductListingInputSchema,
      outputSchema: CANONICAL_TOOL_OUTPUT_SCHEMAS.get_product_listing,
      annotations: readOnlyTool,
    },
    async (input, extra) => {
      requirePermission(extra, options, 'products.read');
      const api = createPresscartApiClient(extra, options);
      const response = await withMediaListAccessGuidance(
        () =>
          api.get(teamRoute(input.team_slug, `/products/marketplace/listings/${input.product_id}`)),
        { api, teamSlug: input.team_slug, runtimeEnv: options.runtimeEnv }
      );
      return jsonResult(normalizePriceFields(response));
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
