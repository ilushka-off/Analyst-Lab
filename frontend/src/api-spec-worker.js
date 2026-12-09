import { parseOpenApi } from './api-spec.js';

self.addEventListener('message', event => {
  const { id, source } = event.data || {};
  try { self.postMessage({ id, result: parseOpenApi(source) }); }
  catch (error) {
    self.postMessage({ id, result: {
      spec: null,
      errors: [{ message: `Не удалось проверить описание: ${error.message || String(error)}` }],
      warnings: [], operations: [], stats: { paths: 0, operations: 0, schemas: 0 }
    } });
  }
});
