import assert from 'node:assert/strict';
import test from 'node:test';

import { filterActiveCatalogRecords } from './active-records.js';

test('returns non-record, non-plain, and non-record-list inputs unchanged', () => {
  assert.equal(filterActiveCatalogRecords(null), null);
  assert.equal(filterActiveCatalogRecords(undefined), undefined);
  assert.equal(filterActiveCatalogRecords('ok'), 'ok');
  assert.equal(filterActiveCatalogRecords(42), 42);

  const date = new Date('2026-01-01T00:00:00.000Z');
  assert.strictEqual(filterActiveCatalogRecords(date), date);

  class CustomContainer {
    records = [{ id: '1', deleted_at: '2026-01-01T00:00:00.000Z' }];
  }
  const instance = new CustomContainer();
  assert.strictEqual(filterActiveCatalogRecords(instance), instance);

  const noRecords = { items: [], total_records: 0 };
  assert.strictEqual(filterActiveCatalogRecords(noRecords), noRecords);

  const invalidRecords = { records: 'not-an-array', total_records: 1 };
  assert.strictEqual(filterActiveCatalogRecords(invalidRecords), invalidRecords);
});

test('returns bare arrays unchanged when all records are active (fast path)', () => {
  const list = [
    { id: '1', name: 'Tech', deleted_at: null },
    { id: '2', name: 'Finance', deleted_at: undefined },
    { id: '3', name: 'Health' },
    'raw-entry',
    null,
  ];

  const result = filterActiveCatalogRecords(list);
  assert.strictEqual(result, list);
});

test('filters archived records from bare arrays without mutating input', () => {
  const list = [
    { id: 'active-null', name: 'Tech', deleted_at: null },
    { id: 'archived-iso', name: 'Legacy', deleted_at: '2026-03-01T00:00:00.000Z' },
    { id: 'active-missing', name: 'Finance' },
    { id: 'archived-empty-string', name: 'Blank', deleted_at: '' },
    { id: 'archived-epoch', name: 'Epoch', deleted_at: 1700000000 },
    { id: 'active-undef', name: 'Science', deleted_at: undefined },
    'non-record-item',
  ];

  const snapshot = [...list];
  const result = filterActiveCatalogRecords(list);

  assert.notStrictEqual(result, list);
  assert.deepEqual(list, snapshot);
  assert.deepEqual(result, [
    { id: 'active-null', name: 'Tech', deleted_at: null },
    { id: 'active-missing', name: 'Finance' },
    { id: 'active-undef', name: 'Science', deleted_at: undefined },
    'non-record-item',
  ]);
});

test('returns the original envelope reference when all records are active (fast path)', () => {
  const response = {
    records: [
      { id: '1', name: 'Tech', deleted_at: null },
      { id: '2', name: 'Finance', deleted_at: undefined },
      { id: '3', name: 'Health' },
      'raw-entry',
      null,
    ],
    total_records: 5,
    total_pages: 1,
    current_page: 1,
    next_page: null,
    previous_page: null,
  };

  const result = filterActiveCatalogRecords(response);
  assert.strictEqual(result, response);
});

test('excludes archived records from paginated envelopes and preserves upstream pagination metadata without mutating input', () => {
  const response = {
    records: [
      { id: 'active-null', name: 'Tech', deleted_at: null },
      { id: 'archived-iso', name: 'Legacy', deleted_at: '2026-03-01T00:00:00.000Z' },
      { id: 'active-missing', name: 'Finance' },
      { id: 'archived-empty-string', name: 'Blank', deleted_at: '' },
      { id: 'archived-epoch', name: 'Epoch', deleted_at: 1700000000 },
      { id: 'active-undef', name: 'Science', deleted_at: undefined },
      'non-record-item',
    ],
    total_records: 47,
    total_pages: 3,
    current_page: 2,
    next_page: 3,
    previous_page: 1,
  };

  const originalRecordsSnapshot = [...response.records];
  const result = filterActiveCatalogRecords(response);

  assert.notStrictEqual(result, response);
  assert.deepEqual(response.records, originalRecordsSnapshot);
  assert.equal(response.total_records, 47);

  assert.deepEqual(result, {
    records: [
      { id: 'active-null', name: 'Tech', deleted_at: null },
      { id: 'active-missing', name: 'Finance' },
      { id: 'active-undef', name: 'Science', deleted_at: undefined },
      'non-record-item',
    ],
    total_records: 47,
    total_pages: 3,
    current_page: 2,
    next_page: 3,
    previous_page: 1,
  });
});

test('preserves envelopes without total_records and when all page records are archived', () => {
  const allRemoved = filterActiveCatalogRecords({
    records: [
      { id: '1', deleted_at: '2026-01-01T00:00:00.000Z' },
      { id: '2', deleted_at: '2026-01-02T00:00:00.000Z' },
    ],
    total_records: 10,
    total_pages: 5,
    current_page: 1,
    next_page: 2,
    previous_page: null,
  });
  assert.deepEqual(allRemoved, {
    records: [],
    total_records: 10,
    total_pages: 5,
    current_page: 1,
    next_page: 2,
    previous_page: null,
  });

  const withoutTotal = filterActiveCatalogRecords({
    records: [{ id: '1', deleted_at: '2026-01-01T00:00:00.000Z' }],
  }) as Record<string, unknown>;
  assert.equal('total_records' in withoutTotal, false);
  assert.deepEqual(withoutTotal.records, []);
});

test('avoids prototype pollution when cloning responses with __proto__ or null prototypes', () => {
  const withProto = JSON.parse(
    '{"__proto__":{"polluted":true},"records":[{"id":"1","deleted_at":null},{"id":"2","deleted_at":"2026-01-01T00:00:00.000Z"}],"total_records":2}'
  ) as Record<string, unknown>;

  const result = filterActiveCatalogRecords(withProto) as Record<string, unknown>;
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
  assert.equal(Object.hasOwn(result, '__proto__'), false);
  assert.equal(result.polluted, undefined);
  assert.deepEqual(result, {
    records: [{ id: '1', deleted_at: null }],
    total_records: 2,
  });

  const nullProto = Object.assign(Object.create(null) as Record<string, unknown>, {
    records: [
      { id: '1', deleted_at: null },
      { id: '2', deleted_at: '2026-01-01T00:00:00.000Z' },
    ],
    total_records: 2,
  });
  const nullProtoResult = filterActiveCatalogRecords(nullProto);
  assert.deepEqual(nullProtoResult, {
    records: [{ id: '1', deleted_at: null }],
    total_records: 2,
  });
});
