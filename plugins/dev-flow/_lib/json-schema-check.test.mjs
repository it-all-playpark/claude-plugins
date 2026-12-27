import { test } from 'vitest';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { schemaErrors } from './json-schema-check.mjs';

const FIX = {
  type: 'object', additionalProperties: false, required: ['applied', 'files'],
  properties: { applied: { type: 'boolean' }, files: { type: 'array', maxItems: 2, items: { type: 'string', maxLength: 3 } }, sha: { type: ['string', 'null'], pattern: '^[0-9a-f]+$' } },
};

test('合う値はエラー 0 件', () => {
  assert.deepEqual(schemaErrors(FIX, { applied: true, files: ['a'], sha: null }), []);
  assert.deepEqual(schemaErrors(null, 'なんでも'), []);
});

test('型・必須・余分なキー・件数・長さ・pattern の違反を場所つきで返す', () => {
  const errors = schemaErrors(FIX, { files: ['long', 'b', 'c'], sha: 'XYZ', extra: 1 });
  assert.equal(errors.length, 5);
  for (const part of ['$: applied が無い', '$: extra は使えないキー', '$.files: 2 件以内', '$.files[0]: 3 字以内', '$.sha: ']) {
    assert.ok(errors.some((e) => e.startsWith(part)), `${part}: ${errors.join(' / ')}`);
  }
  assert.equal(schemaErrors({ type: 'integer', minimum: 1 }, 1.5).length, 1);
  assert.equal(schemaErrors({ enum: ['a', null] }, 'b').length, 1);
});

test('知らないキーワードは黙って通さず throw する', () => {
  assert.throws(() => schemaErrors({ anyOf: [] }, 1), /対応していないキーワード anyOf/);
  assert.throws(() => schemaErrors({ type: 'object', additionalProperties: {} }, {}), /additionalProperties/);
});

test('workflow の script の schema に、対応していない組み合わせのキーワードが無い', () => {
  const dir = new URL('../.claude/workflows/', import.meta.url);
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.js'))) {
    const src = readFileSync(new URL(f, dir), 'utf8');
    assert.doesNotMatch(src, /^\s*(?:anyOf|oneOf|allOf|\$ref|patternProperties|uniqueItems|format|dependentRequired)\s*:/m, f);
  }
});
