import test from 'node:test';
import assert from 'node:assert/strict';

import { normalizePriceFields } from './price-fields.js';

test('normalizes nested Presscart price fields for MCP responses', () => {
  const normalized = normalizePriceFields({
    records: [
      {
        id: 'product-1',
        prices: [
          {
            unit_amount: 1200,
            currency: 'usd',
            pricing_tier: 'basic',
          },
        ],
      },
    ],
  });

  assert.deepEqual(normalized, {
    records: [
      {
        id: 'product-1',
        prices: [
          {
            price: 1200,
            display_price: '$1,200.00',
            currency: 'USD',
            pricing_tier: 'basic',
            is_default_price: true,
          },
        ],
        default_price: {
          price: 1200,
          display_price: '$1,200.00',
          currency: 'USD',
          pricing_tier: 'basic',
          is_default_price: true,
        },
      },
    ],
  });
});

test('uses pro pricing as the default price when present', () => {
  const normalized = normalizePriceFields({
    id: 'product-1',
    prices: [
      {
        unit_amount: 1200,
        currency: 'usd',
        pricing_tier: 'basic',
      },
      {
        unit_amount: 900,
        currency: 'usd',
        pricing_tier: 'pro',
      },
    ],
  });

  assert.deepEqual(normalized, {
    id: 'product-1',
    prices: [
      {
        price: 900,
        display_price: '$900.00',
        currency: 'USD',
        pricing_tier: 'pro',
        is_default_price: true,
      },
      {
        price: 1200,
        display_price: '$1,200.00',
        currency: 'USD',
        pricing_tier: 'basic',
        is_default_price: false,
      },
    ],
    default_price: {
      price: 900,
      display_price: '$900.00',
      currency: 'USD',
      pricing_tier: 'pro',
      is_default_price: true,
    },
  });
});

test('normalizes single product price arrays for product responses', () => {
  const normalized = normalizePriceFields({
    id: 'product-1',
    name: 'Example Product',
    prices: [
      {
        id: 'price-1',
        unit_amount: 1700,
        internal_cost: 850,
        pricing_tier: 'basic',
      },
    ],
  });

  assert.deepEqual(normalized, {
    id: 'product-1',
    name: 'Example Product',
    prices: [
      {
        price: 1700,
        display_price: '$1,700.00',
        id: 'price-1',
        internal_cost: 850,
        pricing_tier: 'basic',
        is_default_price: true,
      },
    ],
    default_price: {
      price: 1700,
      display_price: '$1,700.00',
      id: 'price-1',
      internal_cost: 850,
      pricing_tier: 'basic',
      is_default_price: true,
    },
  });
});

test('leaves non-price objects unchanged', () => {
  assert.deepEqual(normalizePriceFields({ id: 'x', unit_amount: 500 }), {
    id: 'x',
    unit_amount: 500,
  });
});

test('trims currency, defaults whitespace-only currency to USD, and caches invalid currencies', () => {
  const normalized = normalizePriceFields({
    prices: [
      { unit_amount: 100, currency: '   ', pricing_tier: 'pro' },
      { unit_amount: 200, currency: ' eur ', pricing_tier: 'basic' },
      { unit_amount: 300, currency: 'INVALID_CUR', pricing_tier: 'custom' },
      { unit_amount: 400, currency: 'INVALID_CUR', pricing_tier: 'custom2' },
    ],
  }) as { prices: Array<Record<string, unknown>> };

  assert.equal(normalized.prices[0].currency, 'USD');
  assert.equal(normalized.prices[0].display_price, '$100.00');
  assert.equal(normalized.prices[1].currency, 'EUR');
  assert.equal(normalized.prices[1].display_price, '€200.00');
  assert.equal(normalized.prices[2].display_price, '300 INVALID_CUR');
  assert.equal(normalized.prices[3].display_price, '400 INVALID_CUR');
});

test('handles decimal string unit_amount and never emits NaN or Infinity', () => {
  const normalized = normalizePriceFields({
    prices: [
      { unit_amount: '1200.50', currency: 'usd', pricing_tier: 'pro' },
      { unit_amount: NaN, currency: 'usd', pricing_tier: 'bad1' },
      { unit_amount: Infinity, currency: 'usd', pricing_tier: 'bad2' },
      { unit_amount: -Infinity, currency: 'usd', pricing_tier: 'bad3' },
      { unit_amount: 'not-a-number', currency: 'usd', pricing_tier: 'bad4' },
      { unit_amount: -0, currency: 'usd', pricing_tier: 'zero' },
    ],
  }) as { prices: Array<Record<string, unknown>> };

  assert.equal(normalized.prices[0].price, 1200.5);
  assert.equal(normalized.prices[0].display_price, '$1,200.50');
  assert.equal('unit_amount' in normalized.prices[0], false);

  for (const idx of [1, 2, 3, 4]) {
    assert.equal('price' in normalized.prices[idx], false);
    assert.equal('display_price' in normalized.prices[idx], false);
  }
  assert.equal(normalized.prices[4].unit_amount, 'not-a-number');
  assert.equal(normalized.prices[5].price, 0);
  assert.equal(normalized.prices[5].display_price, '$0.00');
});

test('fresh unit_amount wins over stale price/display_price while remaining idempotent', () => {
  const first = normalizePriceFields({
    prices: [
      {
        unit_amount: 1500,
        price: 999,
        display_price: '$999.00',
        currency: 'usd',
        nested: { prices: [{ unit_amount: 250, currency: 'usd' }] },
      },
    ],
  }) as {
    prices: Array<{ price: number; display_price: string; nested: { default_price: { price: number } } }>;
  };

  assert.equal(first.prices[0].price, 1500);
  assert.equal(first.prices[0].display_price, '$1,500.00');
  assert.equal(first.prices[0].nested.default_price.price, 250);

  const second = normalizePriceFields(first);
  assert.deepEqual(second, first);
});

test('sets default_price independently of key order and preserves explicit default_price', () => {
  const undefinedAfter = normalizePriceFields({
    prices: [{ unit_amount: 500, currency: 'usd' }],
    default_price: undefined,
  }) as Record<string, unknown>;
  const undefinedBefore = normalizePriceFields({
    default_price: undefined,
    prices: [{ unit_amount: 500, currency: 'usd' }],
  }) as Record<string, unknown>;

  assert.deepEqual(undefinedAfter.default_price, undefinedBefore.default_price);
  assert.equal((undefinedAfter.default_price as Record<string, unknown>).price, 500);

  const explicitAfter = normalizePriceFields({
    prices: [{ unit_amount: 500, currency: 'usd' }],
    default_price: { custom: true },
  }) as Record<string, unknown>;
  const explicitBefore = normalizePriceFields({
    default_price: { custom: true },
    prices: [{ unit_amount: 500, currency: 'usd' }],
  }) as Record<string, unknown>;

  assert.deepEqual(explicitAfter.default_price, { custom: true });
  assert.deepEqual(explicitBefore.default_price, { custom: true });
});

test('guards against __proto__, circular references, and preserves non-plain objects and DAGs', () => {
  const withProto = Object.defineProperty(
    { prices: [{ unit_amount: 100, currency: 'usd' }] },
    '__proto__',
    { value: { polluted: true }, enumerable: true }
  );
  const protoResult = normalizePriceFields(withProto) as Record<string, unknown>;
  assert.equal('polluted' in protoResult, false);
  assert.equal(Object.getPrototypeOf(protoResult), Object.prototype);

  const cyclic: Record<string, unknown> = {
    id: 'prod-1',
    created: new Date('2026-01-01T00:00:00.000Z'),
    prices: [{ unit_amount: 100, currency: 'usd' }],
  };
  cyclic.self = cyclic;

  const cyclicResult = normalizePriceFields(cyclic) as Record<string, unknown>;
  assert.ok(cyclicResult.created instanceof Date);
  assert.equal(cyclicResult.self, undefined);
  assert.doesNotThrow(() => JSON.stringify(cyclicResult));

  // Shared non-circular DAG reference is normalized in both branches
  const sharedPrice = { unit_amount: 400, currency: 'usd' };
  const dagResult = normalizePriceFields({
    a: { prices: [sharedPrice] },
    b: { prices: [sharedPrice] },
  }) as { a: { default_price: { price: number } }; b: { default_price: { price: number } } };
  assert.equal(dagResult.a.default_price.price, 400);
  assert.equal(dagResult.b.default_price.price, 400);
});

test('handles deeply nested objects and cycles beyond the ancestor Set promotion threshold', () => {
  const root: Record<string, unknown> = { level: 0 };
  let cursor = root;
  for (let i = 1; i <= 40; i += 1) {
    const next: Record<string, unknown> = { level: i };
    cursor.child = next;
    cursor = next;
  }
  const priceNode: Record<string, unknown> = { unit_amount: 750, currency: 'usd' };
  priceNode.back = root;
  cursor.prices = [priceNode];

  const normalized = normalizePriceFields(root) as Record<string, unknown>;
  let walk = normalized;
  for (let i = 1; i <= 40; i += 1) {
    walk = walk.child as Record<string, unknown>;
  }
  const prices = walk.prices as Array<Record<string, unknown>>;
  assert.equal(prices[0]?.price, 750);
  assert.equal(prices[0]?.display_price, '$750.00');
  assert.equal(prices[0]?.back, undefined);
  assert.doesNotThrow(() => JSON.stringify(normalized));
});
