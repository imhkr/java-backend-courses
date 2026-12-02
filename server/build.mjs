// Copies only the public files to dist/public. An allow list: server/, tools/ and .env can never be uploaded.
import { cp, mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildSearchIndex } from '../tools/build-search.mjs';

const here = path.dirname(fileURLToPath(import.meta.url)), root = path.resolve(here, '..'), out = path.join(here, 'dist', 'public');
buildSearchIndex(); // courses/search-index.json, copied below with the lessons
await rm(out, { recursive: true, force: true });
await mkdir(out, { recursive: true });
for (const name of ['index.html', 'site', 'courses']) {
  await cp(path.join(root, name), path.join(out, name), { recursive: true, filter: (src) => !path.basename(src).startsWith('.') });
}
console.log('built', out);
