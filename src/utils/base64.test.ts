import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  concatBytes,
  decodeStrictBase64,
  encodeBase64,
  encodeBase64Url,
  utf8ByteLength,
} from './base64.js';

test('utf8ByteLength matches UTF-8 byte counts across ASCII and multi-byte characters', () => {
  assert.equal(utf8ByteLength(''), 0);
  assert.equal(utf8ByteLength('hello'), 5);
  assert.equal(utf8ByteLength('é'), 2);
  assert.equal(utf8ByteLength('é'.repeat(512)), 1_024);
  assert.equal(utf8ByteLength('€'), 3);
  assert.equal(utf8ByteLength('🚀'), 4);
  assert.equal(utf8ByteLength('Presscart 🚀 café'), Buffer.byteLength('Presscart 🚀 café', 'utf8'));
});

test('concatBytes joins empty, single, and multiple Uint8Array chunks with or without totalLength', () => {
  assert.deepEqual(concatBytes([]), new Uint8Array(0));
  assert.deepEqual(concatBytes([new Uint8Array([1, 2, 3])]), new Uint8Array([1, 2, 3]));
  assert.deepEqual(
    concatBytes([new Uint8Array([1, 2]), new Uint8Array(), new Uint8Array([3, 4, 5])]),
    new Uint8Array([1, 2, 3, 4, 5]),
  );
  assert.deepEqual(
    concatBytes([new Uint8Array([10, 20]), new Uint8Array([30])], 3),
    new Uint8Array([10, 20, 30]),
  );
  // Returns a clean ArrayBuffer-backed copy rather than aliasing an input subarray.
  const backing = new Uint8Array([9, 1, 2, 9]);
  const sub = backing.subarray(1, 3);
  const joined = concatBytes([sub]);
  assert.equal(joined.byteOffset, 0);
  assert.equal(joined.buffer.byteLength, 2);
  assert.deepEqual(joined, new Uint8Array([1, 2]));
});

test('decodeStrictBase64 and encodeBase64 round-trip RFC 4648 test vectors and binary payloads', () => {
  const vectors: ReadonlyArray<[string, string]> = [
    ['', ''],
    ['f', 'Zg=='],
    ['fo', 'Zm8='],
    ['foo', 'Zm9v'],
    ['foob', 'Zm9vYg=='],
    ['fooba', 'Zm9vYmE='],
    ['foobar', 'Zm9vYmFy'],
  ];

  for (const [plain, encoded] of vectors) {
    const expectedBytes = new TextEncoder().encode(plain);
    assert.equal(encodeBase64(expectedBytes), encoded);
    assert.deepEqual(decodeStrictBase64(encoded), expectedBytes);
  }

  // Full 0..255 byte range (exercises '+' and '/' characters in standard base64).
  const allBytes = Uint8Array.from({ length: 256 }, (_, index) => index);
  const encodedAll = encodeBase64(allBytes);
  assert.equal(encodedAll, Buffer.from(allBytes).toString('base64'));
  assert.equal(encodedAll.includes('+'), true);
  assert.equal(encodedAll.includes('/'), true);
  assert.deepEqual(decodeStrictBase64(encodedAll), allBytes);
});

test('encodeBase64 handles large payloads without stack overflow', () => {
  // 256 KiB exceeds typical Function.prototype.apply / spread stack limits.
  const large = new Uint8Array(256 * 1024 + 1);
  for (let index = 0; index < large.byteLength; index += 1) {
    large[index] = (index * 31 + 7) & 0xff;
  }

  const encoded = encodeBase64(large);
  assert.equal(encoded, Buffer.from(large).toString('base64'));
  assert.deepEqual(decodeStrictBase64(encoded), large);
});

test('encodeBase64Url emits URL-safe unpadded RFC 4648 base64url', () => {
  const bytes = new Uint8Array([0xfb, 0xff, 0xfe, 0x3e, 0x3f]);
  assert.equal(encodeBase64Url(bytes), Buffer.from(bytes).toString('base64url'));
  assert.equal(encodeBase64Url(bytes).includes('+'), false);
  assert.equal(encodeBase64Url(bytes).includes('/'), false);
  assert.equal(encodeBase64Url(bytes).includes('='), false);
  assert.equal(encodeBase64Url(new Uint8Array(0)), '');
});

test('decodeStrictBase64 rejects invalid characters, bad padding, whitespace, and non-canonical trailing bits', () => {
  for (const invalid of [
    'a',
    'ab',
    'abc',
    'abcde',
    '====',
    '===A',
    '==AA',
    '=AAA',
    'A===',
    'AA=A',
    'YW=j',
    'YWJj====',
    'not!valid@base64',
    'YW Jj',
    'YWJj\n',
    'YW-j', // base64url '-' not allowed in standard base64
    'YW_j', // base64url '_' not allowed in standard base64
    'éAAA', // non-ASCII
    // Non-canonical trailing bits (RFC 4648 §3.5):
    'AB==', // lower 4 bits of 'B' (1) are non-zero; canonical is 'AA=='
    'Zh==', // lower 4 bits of 'h' are non-zero; canonical for 'f' is 'Zg=='
    'AAB=', // lower 2 bits of 'B' (1) are non-zero; canonical is 'AAA='
    'Zm9=', // lower 2 bits of '9' (61 = 0b111101) are non-zero; canonical for 'fo' is 'Zm8='
  ]) {
    assert.throws(
      () => decodeStrictBase64(invalid),
      /Invalid base64/,
      `expected reject: ${JSON.stringify(invalid)}`,
    );
  }

  // Canonical padded values still pass:
  assert.deepEqual(decodeStrictBase64('AA=='), new Uint8Array([0]));
  assert.deepEqual(decodeStrictBase64('AAA='), new Uint8Array([0, 0]));
  assert.deepEqual(decodeStrictBase64('Zg=='), new TextEncoder().encode('f'));
  assert.deepEqual(decodeStrictBase64('Zm8='), new TextEncoder().encode('fo'));
});
