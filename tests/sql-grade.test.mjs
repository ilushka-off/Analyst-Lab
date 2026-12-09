import assert from 'node:assert/strict';
import { compareResults } from '../frontend/src/sql-grade.js';

const result = (values, columns = ['value'], truncated = false) => ({ columns, values, truncated });
const passes = (a, b, options) => assert.equal(compareResults(a, b, options).passed, true);
const fails = (a, b, options) => assert.equal(compareResults(a, b, options).passed, false);

passes(result([[0.1 + 0.2]]), result([[0.3]]));
passes(result([[1e12 + 1000]]), result([[1e12]]));
fails(result([[1e12 + 100000]]), result([[1e12]]));
fails(result([[0]]), result([[1e-12]]));
fails(result([[Infinity]]), result([[Infinity]]));
fails(result([[NaN]]), result([[NaN]]));

const ordered = result([[1, 'a'], [2, 'b']], ['id', 'label']);
const reversed = result([[2, 'b'], [1, 'a']], ['id', 'label']);
fails(reversed, ordered);
passes(reversed, ordered, { ordered: false });
const mismatch = compareResults(result([[1, 'wrong']], ['id', 'label']), result([[1, 'REFERENCE_SECRET']], ['id', 'label']));
assert.match(mismatch.message, /строка 1, столбец 2/);
assert.equal(mismatch.message.includes('REFERENCE_SECRET'), false);

passes(result([[1], [1], [2]]), result([[1], [2], [1]]), { ordered: false });
fails(result([[1], [1], [2]]), result([[1], [2], [2]]), { ordered: false });
fails(result([[1], [1]]), result([[1]]), { ordered: false });
// First actual row matches both reference rows. The second matches only the first.
passes(result([[1 + 0.9e-8], [1]]), result([[1], [1 + 1.8e-8]]), { ordered: false });

passes(result([[null]]), result([[null]]));
fails(result([[null]]), result([[0]]));
fails(result([[null]]), result([['']]));
fails(result([[0]]), result([['']]));
fails(result([[1]]), result([['1']]));
fails(result([['a ']]), result([['a']]));
passes(result([[1]], [' VALUE ']), result([[1]], ['value']));
fails(result([[1]], ['wrong']), result([[1]], ['value']));
passes(result([[1]], ['total']), result([[1]], ['sum(price)']), { expectedColumns: ['total'] });
fails(result([[1]], ['value']), result([[1, 2]], ['value', 'other']));
fails(result([[1]], ['other']), result([[1]], ['value']), { ordered: false });
passes(result([]), result([]));
fails(result([[1]], ['value'], true), result([[1]]));
fails(result([[1]]), result([[1]], ['value'], true));
assert.match(compareResults(result([], ['value'], true), result([])).message, /обрезан/);

fails(null, result([]));
fails(result([]), null);
fails(result([[1, 2]], ['value']), result([[1]], ['value']));
fails(result([[1]]), result([[1]]), { expectedColumns: [] });
passes(result([[new Uint8Array([0, 255])]]), result([[new Uint8Array([0, 255])]]));
fails(result([[new Uint8Array([0, 255])]]), result([[new Uint8Array([0, 254])]]));

console.log('sql-grade: relative floats, ordered/multiset matching, duplicate counts, aliases, nulls and truncation passed');
