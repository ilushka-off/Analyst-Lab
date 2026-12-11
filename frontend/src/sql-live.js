export const SQL_LIVE_MAX_BYTES = 400000;
export const SQL_INTERVIEW_MAX_BYTES = 250000;
const MAX_RESULTS = 3, MAX_ROWS = 100, MAX_COLUMNS = 40, MAX_CELL = 2000, MAX_SQL = 20000;
const encoder = new TextEncoder();
const bytes = value => encoder.encode(JSON.stringify(value)).length;

function limitedText(value, limit) {
  const text = typeof value === 'string' ? value : String(value ?? '');
  if (text.length <= limit) return text;
  let end = limit - 1;
  if (/[\uD800-\uDBFF]/.test(text[end - 1] || '')) end--;
  return text.slice(0, end) + '…';
}
function scalar(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) return value;
  if (ArrayBuffer.isView(value)) return `[BLOB · ${value.byteLength} байт]`;
  return limitedText(value, MAX_CELL);
}
function nonnegative(value, fallback = 0) {
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}

/** A bounded display snapshot, never a database replication or executable query queue. */
export function normalizeSqlLiveExtra(extra) {
  return boundedSqlLiveExtra(extra, SQL_LIVE_MAX_BYTES);
}

function boundedSqlLiveExtra(extra, maxBytes, displayTruncated = false) {
  const source = extra?.lastRun;
  if (!source || typeof source !== 'object' || !['running', 'success', 'error'].includes(source.status)) return {};
  const run = {
    kind: ['query', 'check', 'preview'].includes(source.kind) ? source.kind : 'query',
    sql: limitedText(source.sql, MAX_SQL),
    sqlTruncated: source.sqlTruncated === true || (typeof source.sql === 'string' && source.sql.length > MAX_SQL),
    status: source.status,
    results: [],
    modified: Math.floor(nonnegative(source.modified))
  };
  if (typeof source.error === 'string') run.error = limitedText(source.error, 4000);
  if (Number.isFinite(source.durationMs)) run.durationMs = nonnegative(source.durationMs);
  if (Number.isFinite(source.finishedAt)) run.finishedAt = Math.floor(nonnegative(source.finishedAt));
  if (source.displayTruncated === true || displayTruncated) run.displayTruncated = true;
  // The answer is stored separately. Under a small room budget, omit duplicate
  // run text before sacrificing any of the candidate's SQL, notes or task.
  if (bytes({ lastRun: run }) > maxBytes) {
    run.displayTruncated = true;
    delete run.error;
    if (bytes({ lastRun: run }) > maxBytes) { run.sql = ''; run.sqlTruncated = true; }
    if (bytes({ lastRun: run }) > maxBytes) { delete run.durationMs; delete run.finishedAt; }
    if (bytes({ lastRun: run }) > maxBytes) return {};
  }

  const resultSets = Array.isArray(source.results) ? source.results : [];
  let remaining = maxBytes - bytes({ lastRun: run });
  for (const result of resultSets.slice(0, MAX_RESULTS)) {
    if (!result || !Array.isArray(result.columns) || !Array.isArray(result.values)) continue;
    const columns = result.columns.slice(0, MAX_COLUMNS).map(value => limitedText(value, 200));
    const next = {
      columns, values: [],
      rowCount: Math.max(result.values.length, Math.floor(nonnegative(result.rowCount))),
      truncated: result.truncated === true || resultSets.length > MAX_RESULTS
        || result.columns.length > MAX_COLUMNS || result.values.length > MAX_ROWS
        || columns.some((value, index) => value !== result.columns[index])
    };
    const overhead = bytes(next) + (run.results.length ? 1 : 0);
    if (overhead > remaining) break;
    remaining -= overhead;
    for (const row of result.values.slice(0, MAX_ROWS)) {
      if (!Array.isArray(row)) { next.truncated = true; continue; }
      const values = columns.map((_, index) => scalar(row[index]));
      if (row.length !== columns.length || values.some((value, index) => value !== row[index])) next.truncated = true;
      let cost = bytes(values) + (next.values.length ? 1 : 0);
      if (cost > remaining) {
        // Keep the first row useful even for forty very long values. Subsequent
        // rows are omitted when the shared byte budget is exhausted.
        if (next.values.length) { next.truncated = true; break; }
        let length = MAX_CELL;
        while (cost > remaining && length > 16) {
          length = Math.floor(length / 2);
          for (let index = 0; index < values.length; index++) {
            if (typeof values[index] === 'string') values[index] = limitedText(values[index], length);
          }
          cost = bytes(values);
        }
        next.truncated = true;
        if (cost > remaining) break;
      }
      next.values.push(values); remaining -= cost;
    }
    if (next.values.length < result.values.length) next.truncated = true;
    run.results.push(next);
  }
  if (run.results.length < resultSets.length && run.results.length) run.results.at(-1).truncated = true;
  // Changing false to true shortens JSON by one byte; all result metadata was
  // reserved before rows, so the incremental budget bounds the final UTF-8 body.
  return { lastRun: run };
}

/** Keep the complete answer within the interview room's artifact byte limit.
 * Only display-only run data may be shortened; an oversized answer remains
 * intact so the parent can report its existing explicit size error.
 */
export function buildSqlInterviewArtifact(snapshot, extra) {
  const artifact = { snapshot, extra: normalizeSqlLiveExtra(extra) };
  if (bytes(artifact) <= SQL_INTERVIEW_MAX_BYTES) return artifact;
  const empty = { snapshot, extra: {} }, baseBytes = bytes(empty);
  if (baseBytes >= SQL_INTERVIEW_MAX_BYTES) return empty;
  // The empty object occupies two bytes in baseBytes. All other JSON framing
  // and the unmodified snapshot are already reserved before budgeting results.
  artifact.extra = boundedSqlLiveExtra(extra, SQL_INTERVIEW_MAX_BYTES - baseBytes + 2, true);
  return artifact;
}
