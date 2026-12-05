import test from 'node:test';
import assert from 'node:assert/strict';

import { teamBySlugRoute, teamRoute } from './team-routes.js';
import { teamSlugSchema } from '../tools/schemas.js';
import { directoryTeamSlugSchema } from '../directory/tools/definition.js';

test('builds encoded team-scoped route paths and trims surrounding whitespace', () => {
  assert.equal(teamRoute('team one', '/orders'), '/teams/team%20one/orders');
  assert.equal(teamBySlugRoute('team one'), '/teams/slug/team%20one');
  assert.equal(teamRoute('  acme-media  ', '/orders'), '/teams/acme-media/orders');
  assert.equal(teamBySlugRoute('  team one  '), '/teams/slug/team%20one');
});

test('teamRoute and teamBySlugRoute reject empty, dot-only, and lone surrogate slugs', () => {
  for (const invalid of ['', '   ', '.', '..', '...', ' .. ', '\uD800']) {
    assert.throws(() => teamRoute(invalid, '/orders'), /Invalid team slug/);
    assert.throws(() => teamBySlugRoute(invalid), /Invalid team slug/);
  }
});

test('teamSlugSchema rejects path traversal, structural chars, control chars, and lone surrogates', () => {
  assert.equal(directoryTeamSlugSchema, teamSlugSchema);
  assert.equal(teamSlugSchema.safeParse('acme-media').success, true);
  assert.equal(teamSlugSchema.safeParse("o'neil.co~1").success, true);
  assert.equal(teamSlugSchema.safeParse('studio-𠮷').success, true);

  for (const invalid of [
    '',
    '   ',
    '.',
    '..',
    '...',
    'a/b',
    'a\\b',
    'a?x=1',
    'a#hash',
    'a%2Fb',
    'a&b=1',
    'team one',
    'team\nname',
    'team\uD800slug',
    'team\uDC00slug',
    '\uDC00\uD800',
  ]) {
    assert.equal(teamSlugSchema.safeParse(invalid).success, false, `should reject ${JSON.stringify(invalid)}`);
  }
});
