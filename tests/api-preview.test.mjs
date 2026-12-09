import test from 'node:test';
import assert from 'node:assert/strict';
import { ApiPreview, schemaType } from '../frontend/src/api-preview.js';

function previewFor(spec) {
  const preview = Object.create(ApiPreview.prototype);
  preview.spec = spec;
  return preview;
}

test('preview distinguishes arrays, nullable unions, references and boolean schemas', () => {
  assert.equal(schemaType({ type: 'array', items: { $ref: '#/components/schemas/Book' } }), 'array<Book>');
  assert.equal(schemaType({ type: ['string', 'null'] }), 'string | null');
  assert.equal(schemaType({ type: 'string', format: 'uuid' }), 'string · uuid');
  assert.equal(schemaType({ oneOf: [{ type: 'string' }, { type: 'number' }] }), 'oneOf · 2 варианта');
  assert.equal(schemaType(true), 'любой тип');
  assert.equal(schemaType(false), 'запрещено');
});

test('preview resolves chained local refs with caller metadata and does not fetch external refs', () => {
  const preview = previewFor({ components: { schemas: {
    'Book/Title': { type: 'string', description: 'Original' },
    Alias: { $ref: '#/components/schemas/Book~1Title' },
    Denied: false
  } } });
  const resolved = preview._resolve({ $ref: '#/components/schemas/Alias', description: 'Override' });
  assert.equal(resolved.value.type, 'string');
  assert.equal(resolved.value.description, 'Override');
  assert.equal(preview._resolve({ $ref: '#/components/schemas/Denied' }).value, false);
  assert.equal(preview._resolve({ $ref: '#/components/schemas/Missing' }).missing, true);
  assert.equal(preview._resolve({ $ref: 'https://example.invalid/openapi.yaml#/components/schemas/Book' }).external, true);
});

test('preview terminates circular reference chains', () => {
  const preview = previewFor({ components: { schemas: {
    A: { $ref: '#/components/schemas/B' }, B: { $ref: '#/components/schemas/A' }
  } } });
  const resolved = preview._resolve({ $ref: '#/components/schemas/A' });
  assert.equal(resolved.recursive, true);
  assert.equal(resolved.value, null);
});

test('operation parameters override path parameters by both location and name', () => {
  const preview = previewFor({ components: { parameters: {
    Id: { in: 'path', name: 'id', required: true, schema: { type: 'integer' } }
  } } });
  const result = preview._parameters([
    { $ref: '#/components/parameters/Id' },
    { in: 'query', name: 'limit', schema: { type: 'integer', default: 10 } }
  ], [
    { in: 'query', name: 'limit', schema: { type: 'integer', default: 25 } },
    { in: 'query', name: 'id', schema: { type: 'string' } }
  ]);
  assert.equal(result.length, 3);
  assert.equal(result[0].value.in, 'path');
  assert.equal(result[1].value.schema.default, 25);
  assert.equal(result[2].value.in, 'query');
});
