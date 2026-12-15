import assert from 'node:assert/strict';
import test from 'node:test';

import { toMarketplaceListingFilters } from './marketplace-filters.js';
import { appendQueryFilters } from './query-filters.js';

const DISCLAIMER_ID = '7a1f6f0e-2a53-4a0e-9f0e-1c7c4f6f2b11';

test('returns undefined when no filters are provided', () => {
  assert.equal(toMarketplaceListingFilters(undefined), undefined);
});

test('renames every range filter to the flat min_/max_ names the marketplace API reads', () => {
  assert.deepEqual(
    toMarketplaceListingFilters({
      pricing: { min: 100, max: 500 },
      domain_authority: { min: 40, max: 90 },
      domain_ranking: { min: 35, max: 85 },
      turnaround_time: { min: 1, max: 7 },
    }),
    {
      min_price: 100,
      max_price: 500,
      min_da: 40,
      max_da: 90,
      min_dr: 35,
      max_dr: 85,
      min_tat: 1,
      max_tat: 7,
    }
  );
});

test('keeps a zero bound and drops an omitted bound', () => {
  assert.deepEqual(
    toMarketplaceListingFilters({
      pricing: { min: 0 },
      domain_authority: { max: 0 },
      domain_ranking: {},
    }),
    { min_price: 0, max_da: 0 }
  );
});

test('wraps the singular channel, placement, and disclaimer filters in the plural arrays', () => {
  assert.deepEqual(
    toMarketplaceListingFilters({
      channel_type: 'WEBSITE',
      placement_type: 'FULL_FEATURE',
      disclaimer: DISCLAIMER_ID,
    }),
    {
      channel_types: ['WEBSITE'],
      placement_types: ['FULL_FEATURE'],
      disclaimer_ids: [DISCLAIMER_ID],
    }
  );
});

test('passes the filters the marketplace API already names the same way through unchanged', () => {
  assert.deepEqual(
    toMarketplaceListingFilters({
      search: 'forbes',
      is_do_follow: true,
      is_indexed: false,
      tags: ['Tech', 'Finance'],
      country: 'United States',
      state: 'California',
      city: 'San Francisco',
    }),
    {
      search: 'forbes',
      is_do_follow: true,
      is_indexed: false,
      tags: ['Tech', 'Finance'],
      country: 'United States',
      state: 'California',
      city: 'San Francisco',
    }
  );
});

test('serializes to the exact query keys the marketplace API parses', () => {
  const query = appendQueryFilters(
    { limit: 100 },
    toMarketplaceListingFilters({
      pricing: { max: 500 },
      domain_authority: { min: 40 },
      domain_ranking: { min: 35 },
      turnaround_time: { max: 7 },
      channel_type: 'WEBSITE',
      placement_type: 'FULL_FEATURE',
      disclaimer: DISCLAIMER_ID,
      tags: ['Tech'],
    })
  );

  assert.deepEqual(query, {
    limit: 100,
    'filters[channel_types][0]': 'WEBSITE',
    'filters[placement_types][0]': 'FULL_FEATURE',
    'filters[disclaimer_ids][0]': DISCLAIMER_ID,
    'filters[tags][0]': 'Tech',
    'filters[max_tat]': 7,
    'filters[max_price]': 500,
    'filters[min_da]': 40,
    'filters[min_dr]': 35,
  });
});

test('never emits the nested or singular names the marketplace API ignores', () => {
  const query = appendQueryFilters(
    {},
    toMarketplaceListingFilters({
      status: 'ACTIVE',
      pricing: { min: 1, max: 2 },
      domain_authority: { min: 1, max: 2 },
      domain_ranking: { min: 1, max: 2 },
      turnaround_time: { min: 1, max: 2 },
      channel_type: 'NEWSLETTER',
      placement_type: 'MENTION',
      disclaimer: DISCLAIMER_ID,
    })
  );

  for (const key of Object.keys(query)) {
    assert.doesNotMatch(
      key,
      /^filters\[(pricing|domain_authority|domain_ranking|turnaround_time|channel_type|placement_type|disclaimer|status)\]/
    );
  }
});

test('treats status ACTIVE as a no-op because the marketplace only lists active listings', () => {
  assert.deepEqual(toMarketplaceListingFilters({ status: 'ACTIVE', search: 'forbes' }), {
    search: 'forbes',
  });
});

test('rejects any other status instead of silently returning active listings', () => {
  for (const status of ['DRAFT', 'PENDING_REVIEW', 'INACTIVE', 'ARCHIVED']) {
    assert.throws(
      () => toMarketplaceListingFilters({ status }),
      (error: unknown) =>
        error instanceof Error &&
        error.message.includes(`filters.status "${status}" is not supported`) &&
        error.message.includes('ACTIVE'),
      status
    );
  }
});

test('rejects a disclaimer that is not a UUID and points to list_disclaimers', () => {
  assert.throws(
    () => toMarketplaceListingFilters({ disclaimer: 'Sponsored' }),
    /filters\.disclaimer must be a disclaimer UUID.*list_disclaimers/
  );
});

test('trims the disclaimer and ignores a blank one', () => {
  assert.deepEqual(toMarketplaceListingFilters({ disclaimer: `  ${DISCLAIMER_ID} ` }), {
    disclaimer_ids: [DISCLAIMER_ID],
  });
  assert.deepEqual(toMarketplaceListingFilters({ disclaimer: '   ' }), {});
});

test('rejects fractional and out-of-range int32 bounds for DA, DR, and turnaround_time while allowing fractional pricing', () => {
  assert.deepEqual(toMarketplaceListingFilters({ pricing: { min: 99.5, max: 499.99 } }), {
    min_price: 99.5,
    max_price: 499.99,
  });
  for (const input of [
    { domain_authority: { min: 40.5 } },
    { domain_ranking: { max: 2147483648 } },
    { turnaround_time: { max: 1.5 } },
    { domain_authority: { min: -2147483649 } },
  ]) {
    assert.throws(() => toMarketplaceListingFilters(input), /32-bit integer/);
  }
});
