// Local course site server: static files plus the same /api routes Cloudflare runs (api.js).
// One owner and no password here, so it listens on this Mac only.
import express from 'express';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { handleApi } from './api.js';
import { createStore } from './store.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const store = await createStore();
const { buildSearchIndex } = await import('../tools/build-search.mjs');
buildSearchIndex(); // the search page reads courses/search-index.json
const deps = {
  store,
  lessonText: (course, lesson) => readFile(path.join(ROOT, 'courses', course, 'lessons', `${lesson}.md`), 'utf8').catch(() => ''),
  waitUntil: (p) => p.catch(e => console.error('[api]', e.message)),
};

const app = express();
app.disable('x-powered-by');

app.use('/api', async (req, res) => {
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string') headers.set(k, v);
  const hasBody = req.method !== 'GET' && req.method !== 'HEAD';
  const r = await handleApi(new Request(`http://localhost${req.originalUrl}`, {
    method: req.method, headers, ...(hasBody && { body: Readable.toWeb(req), duplex: 'half' }),
  }), deps);
  res.status(r.status);
  r.headers.forEach((v, k) => res.setHeader(k, v));
  if (!r.body) return res.end();
  res.flushHeaders();
  // a closed tab cancels the stream, which stops the AI call
  await pipeline(Readable.fromWeb(r.body), res).catch(() => {});
});

// Only the public parts of the folder are served (never server/ or .git).
app.use('/site', express.static(path.join(ROOT, 'site')));
app.use('/courses', express.static(path.join(ROOT, 'courses')));
app.get('/', (_req, res) => res.sendFile(path.join(ROOT, 'index.html')));

const port = Number(process.env.PORT) || 8000;
app.listen(port, '127.0.0.1', () => console.log(`Course site on http://localhost:${port} (storage: ${store.kind})`));
