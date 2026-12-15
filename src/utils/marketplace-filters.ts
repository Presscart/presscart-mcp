import type { QueryFilters, RangeFilter } from './query-filters.js';

/**
 * The `filters` input advertised by `list_product_listings`.
 *
 * These names are the MCP contract. The marketplace listings API reads different names for
 * most of them, so `toMarketplaceListingFilters` translates before the request is built.
 */
export type MarketplaceListingFilterInput = {
  search?: string;
  status?: string;
  channel_type?: string;
  placement_type?: string;
  is_do_follow?: boolean;
  is_indexed?: boolean;
  disclaimer?: string;
  tags?: string[];
  turnaround_time?: RangeFilter;
  pricing?: RangeFilter;
  domain_authority?: RangeFilter;
  domain_ranking?: RangeFilter;
  country?: string;
  state?: string;
  city?: string;
};

// The marketplace listings API only ever returns active listings and has no status filter.
const MARKETPLACE_LISTING_STATUS = 'ACTIVE';

// Matches the `outlet_channels.disclaimer_id` column, which the API compares as a UUID.
const DISCLAIMER_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// MCP range filter name -> the flat [min, max] names the marketplace listings API reads.
const RANGE_FILTER_NAMES = [
  ['turnaround_time', 'min_tat', 'max_tat'],
  ['pricing', 'min_price', 'max_price'],
  ['domain_authority', 'min_da', 'max_da'],
  ['domain_ranking', 'min_dr', 'max_dr'],
] as const;

// Filters the marketplace listings API reads under the same name the MCP advertises.
const SHARED_FILTER_NAMES = [
  'search',
  'is_do_follow',
  'is_indexed',
  'tags',
  'country',
  'state',
  'city',
] as const;

/**
 * Translates the advertised `list_product_listings` filters into the names the marketplace
 * listings API reads (`productListingsFiltersSchema` in the Presscart API).
 *
 * The API silently drops filter names it does not know, so an untranslated filter returns
 * unfiltered results instead of failing. Pass the result to `appendQueryFilters`.
 *
 * @throws {Error} When `status` is anything but ACTIVE, or `disclaimer` is not a UUID.
 */
export function toMarketplaceListingFilters(
  filters: MarketplaceListingFilterInput | undefined
): QueryFilters | undefined {
  if (!filters) return undefined;

  assertSupportedStatus(filters.status);

  const translated: QueryFilters = {};

  for (const name of SHARED_FILTER_NAMES) {
    const value = filters[name];
    if (value !== undefined && value !== null) translated[name] = value;
  }

  if (filters.channel_type) translated.channel_types = [filters.channel_type];
  if (filters.placement_type) translated.placement_types = [filters.placement_type];

  const disclaimerId = readDisclaimerId(filters.disclaimer);
  if (disclaimerId) translated.disclaimer_ids = [disclaimerId];

  for (const [name, minName, maxName] of RANGE_FILTER_NAMES) {
    const range = filters[name];
    if (!range) continue;
    if (typeof range.min === 'number') translated[minName] = range.min;
    if (typeof range.max === 'number') translated[maxName] = range.max;
  }

  return translated;
}

function assertSupportedStatus(status: string | undefined) {
  if (status === undefined || status === MARKETPLACE_LISTING_STATUS) return;

  throw new Error(
    `filters.status "${status}" is not supported: list_product_listings only returns ${MARKETPLACE_LISTING_STATUS} marketplace listings. Omit filters.status and retry.`
  );
}

function readDisclaimerId(disclaimer: string | undefined): string | undefined {
  const trimmed = typeof disclaimer === 'string' ? disclaimer.trim() : '';
  if (!trimmed) return undefined;

  if (!DISCLAIMER_ID_PATTERN.test(trimmed)) {
    throw new Error(
      'filters.disclaimer must be a disclaimer UUID, not a disclaimer name. Call list_disclaimers and pass the id of the disclaimer to filter by.'
    );
  }
  return trimmed;
}
