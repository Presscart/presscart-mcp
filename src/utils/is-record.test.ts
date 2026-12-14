import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { asRecord, isRecord } from './is-record.js';

const SRC = fileURLToPath(new URL('..', import.meta.url));
const CANONICAL = path.join(SRC, 'utils/is-record.ts');

const COPIED_PREDICATE =
  /typeof\s+(\w+)\s*===\s*['"]object['"]\s*&&\s*\1\s*!==\s*null\s*&&\s*!Array\.isArray\(\s*\1\s*\)/g;
const NULL_FIRST_PREDICATE =
  /(\w+)\s*!==\s*null\s*&&\s*typeof\s+\1\s*===\s*['"]object['"]\s*&&\s*!Array\.isArray\(\s*\1\s*\)/g;
const INVERTED_PREDICATE =
  /typeof\s+(\w+)\s*!==\s*['"]object['"]\s*\|\|\s*\1\s*===\s*null\s*\|\|\s*Array\.isArray\(\s*\1\s*\)/g;
const TRUTHY_GUARD =
  /!\s*(\w+)\s*\|\|\s*typeof\s+\1\s*!==\s*['"]object['"]\s*\|\|\s*Array\.isArray\(\s*\1\s*\)/g;
const LOCAL_HELPER = /\b(?:function|const)\s+(?:asRecord|isPlainRecord)\b/g;

const FIX =
  'Import asRecord or isRecord from src/utils/is-record.ts. Do not declare another asRecord or isPlainRecord, and do not copy the object-and-not-array check.';

function typescriptFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...typescriptFiles(full));
    else if (entry.name.endsWith('.ts')) files.push(full);
  }
  return files;
}

test('asRecord delegates to isRecord and rejects arrays', () => {
  const record = { id: 'team-1' };
  const nullProto = Object.create(null) as Record<string, unknown>;
  assert.equal(asRecord(record), record);
  assert.equal(asRecord(nullProto), nullProto);
  assert.equal(asRecord(null), undefined);
  assert.equal(asRecord([]), undefined);
  assert.equal(asRecord('team-1'), undefined);
  assert.equal(isRecord(record), true);
  assert.equal(isRecord([]), false);
});

test('record narrowing lives only in src/utils/is-record.ts', () => {
  const copies: string[] = [];
  for (const file of typescriptFiles(SRC)) {
    if (file === CANONICAL) continue;
    const text = readFileSync(file, 'utf8');
    for (const pattern of [
      COPIED_PREDICATE,
      NULL_FIRST_PREDICATE,
      INVERTED_PREDICATE,
      TRUTHY_GUARD,
      LOCAL_HELPER,
    ]) {
      pattern.lastIndex = 0;
      if (pattern.test(text)) copies.push(path.relative(SRC, file));
    }
  }
  const unique = [...new Set(copies)];
  assert.deepEqual(unique, [], `${FIX}\n${unique.join('\n')}`);
});
