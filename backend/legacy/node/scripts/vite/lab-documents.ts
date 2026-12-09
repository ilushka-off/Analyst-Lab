import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Plugin } from 'vite';

/** Serve the same authored HTML through route handlers and the static asset layer. */
export function labDocuments(): Plugin {
  const name = 'virtual:lab-documents', internal = '\0' + name;
  return {
    name: 'lab-documents',
    resolveId(id) { if (id === name) return internal; },
    load(id) {
      if (id !== internal) return;
      return [['er', 'index.html'], ['sql', 'sql.html'], ['api', 'api.html'], ['lab', 'lab.html'], ['interview', 'interview.html'], ['learning', 'learning.html']].map(([key, file]) => {
        const path = resolve('public', file); this.addWatchFile(path);
        return `export const ${key} = ${JSON.stringify(readFileSync(path, 'utf8'))};`;
      }).join('\n');
    },
  };
}
