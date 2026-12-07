import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';

import { constantTimeEqual, sha256Base64Url, sha256Bytes, sha256Hex } from './crypto.js';

test('sha256Bytes, sha256Hex, and sha256Base64Url match known SHA-256 vectors for strings and Uint8Arrays', async () => {
  // Known FIPS 180-4 empty-string and "abc" SHA-256 vectors
  assert.equal(
    await sha256Hex(''),
    'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
  );
  assert.equal(
    await sha256Hex('abc'),
    'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
  );

  for (const input of ['', 'abc', 'presscart-mcp 🚀', 'a'.repeat(10_000)]) {
    const expectedHex = createHash('sha256').update(input, 'utf8').digest('hex');
    const expectedBase64Url = createHash('sha256').update(input, 'utf8').digest('base64url');
    const expectedBytes = new Uint8Array(createHash('sha256').update(input, 'utf8').digest());

    assert.equal(await sha256Hex(input), expectedHex);
    assert.equal(await sha256Base64Url(input), expectedBase64Url);
    assert.deepEqual(await sha256Bytes(input), expectedBytes);

    const encoded = new TextEncoder().encode(input);
    assert.equal(await sha256Hex(encoded), expectedHex);
    assert.equal(await sha256Base64Url(encoded), expectedBase64Url);
    assert.deepEqual(await sha256Bytes(encoded), expectedBytes);
  }
});

test('sha256Bytes handles Uint8Array subarrays with non-zero byteOffset accurately', async () => {
  const full = new TextEncoder().encode('xxhello-worldyy');
  const slice = full.subarray(2, 13); // 'hello-world'
  assert.equal(await sha256Hex(slice), await sha256Hex('hello-world'));
});

test('constantTimeEqual compares equal and unequal strings across matching and mismatched lengths', async () => {
  assert.equal(await constantTimeEqual('', ''), true);
  assert.equal(await constantTimeEqual('secret-token', 'secret-token'), true);
  assert.equal(await constantTimeEqual('unicode-🚀-token', 'unicode-🚀-token'), true);

  assert.equal(await constantTimeEqual('secret-token', 'secret-tokeN'), false);
  assert.equal(await constantTimeEqual('secret-token', 'secret-token-extra'), false);
  assert.equal(await constantTimeEqual('', 'a'), false);
  assert.equal(await constantTimeEqual('short', 'much-longer-secret-value'), false);
});
