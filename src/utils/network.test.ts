import assert from 'node:assert/strict';
import { test } from 'node:test';

import { formatHostForOrigin, isIpv4, isIpv6, isLoopbackHostname } from './network.js';

test('isIpv4 validates strict decimal dotted-quad IPv4 addresses only', () => {
  for (const valid of ['0.0.0.0', '127.0.0.1', '127.0.0.42', '10.20.30.40', '255.255.255.255']) {
    assert.equal(isIpv4(valid), true, `expected valid IPv4: ${valid}`);
  }

  for (const invalid of [
    '',
    '127.1',
    '127.0.1',
    '127.0.0.1.1',
    '256.0.0.1',
    '127.0.0.256',
    '01.0.0.1',
    '00.0.0.1',
    '0177.0.0.1',
    '127.00.0.1',
    '0x7f.0.0.1',
    '2130706433',
    '127.0.0.1:8080',
    ' 127.0.0.1',
    '127.0.0.1 ',
    '.127.0.0.1',
    '127.0.0.1.',
    '127.0..1',
    '-1.0.0.1',
    '+1.0.0.1',
    '127.example.com',
    '::1',
  ]) {
    assert.equal(isIpv4(invalid), false, `expected invalid IPv4: ${invalid}`);
  }
});

test('isIpv6 validates strict RFC 4291 IPv6 addresses including compressed and IPv4-mapped forms', () => {
  for (const valid of [
    '::',
    '::1',
    '1::',
    '2001:db8::1',
    '2001:DB8::1',
    '2001:0db8:0000:0000:0000:0000:0000:0001',
    '1:2:3:4:5:6:7:8',
    '::2:3:4:5:6:7:8',
    '1:2:3:4:5:6:7::',
    '::ffff:127.0.0.1',
    '::127.0.0.1',
    '64:ff9b::192.0.2.33',
    '1:2:3:4:5:6:192.0.2.1',
    '1:2:3:4:5::127.0.0.1',
    '0:0:0:0:0:0:0:1',
  ]) {
    assert.equal(isIpv6(valid), true, `expected valid IPv6: ${valid}`);
  }

  for (const invalid of [
    '',
    ':',
    ':::',
    '[::1]',
    ' ::1',
    '::1 ',
    '1::2::3',
    ':1:2:3:4:5:6:7',
    '1:2:3:4:5:6:7:',
    '1:2:3:4:5:6:7',
    '1:2:3:4:5:6:7:8:9',
    '1::2:3:4:5:6:7:8',
    '::1:2:3:4:5:6:7:8',
    '12345::1',
    'gggg::1',
    '1:2:3:4:5:6:7:192.0.2.1',
    '1:2:3:4:5:6::127.0.0.1',
    '127.0.0.1::',
    '::01.0.0.1',
    '::256.0.0.1',
    '127.0.0.1',
    'localhost',
    'example.com:8080',
  ]) {
    assert.equal(isIpv6(invalid), false, `expected invalid IPv6: ${invalid}`);
  }
});

test('isLoopbackHostname classifies localhost, IPv4 127.0.0.0/8, and IPv6 loopback while rejecting obfuscated/hostile inputs', () => {
  for (const loopback of [
    'localhost',
    'LOCALHOST',
    '  LocalHost  ',
    '127.0.0.1',
    '127.0.0.42',
    '127.255.255.254',
    '::1',
    '[::1]',
    ' [::1] ',
  ]) {
    assert.equal(isLoopbackHostname(loopback), true, `expected loopback: ${loopback}`);
  }

  for (const nonLoopback of [
    '',
    '127.example.com',
    '127.0.0.1.attacker.example',
    'localhost.attacker.example',
    '0177.0.0.1',
    '127.1',
    '127.00.0.1',
    '127.0.0.256',
    '2130706433',
    '0x7f000001',
    '[localhost]',
    '[127.0.0.1]',
    '128.0.0.1',
    '0.0.0.0',
    '2001:db8::1',
    'mcp.presscart.com',
  ]) {
    assert.equal(isLoopbackHostname(nonLoopback), false, `expected non-loopback: ${nonLoopback}`);
  }
});

test('formatHostForOrigin brackets bare IPv6 literals without miswrapping bracketed IPv6 or host:port', () => {
  assert.equal(formatHostForOrigin('::1'), '[::1]');
  assert.equal(formatHostForOrigin('[::1]'), '[::1]');
  assert.equal(formatHostForOrigin('2001:DB8::1'), '[2001:db8::1]');
  assert.equal(formatHostForOrigin('[2001:DB8::1]'), '[2001:db8::1]');
  assert.equal(formatHostForOrigin(' ::FFFF:127.0.0.1 '), '[::ffff:127.0.0.1]');
  assert.equal(formatHostForOrigin('example.com:8080'), 'example.com:8080');
  assert.equal(formatHostForOrigin('127.0.0.1:8080'), '127.0.0.1:8080');
  assert.equal(formatHostForOrigin('MCP.Presscart.Test'), 'mcp.presscart.test');
});
