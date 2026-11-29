// Course site server: serves the static site, an AI tutor chat, and saved highlights.
// AI keys stay on the server. Browsers identify themselves with an anonymous id (X-User-Id).
import express from 'express';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createStore } from './store.js';
import { chatStream } from './ai.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SLUG = /^[a-z0-9-]{1,80}$/;
const USER = /^[a-zA-Z0-9-]{8,64}$/;

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '64kb' }));

const store = await createStore();

function userId(req, res) {
  const id = req.get('x-user-id');
  if (!id || !USER.test(id)) { res.status(400).json({ error: 'missing or invalid X-User-Id' }); return null; }
  return id;
}

// ---- highlights ---------------------------------------------------------
const str = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');

app.get('/api/highlights', async (req, res) => {
  const user = userId(req, res); if (!user) return;
  const { course, lesson } = req.query;
  const filter = { user };
  if (course) { if (!SLUG.test(course)) return res.status(400).end(); filter.course = course; }
  if (lesson) { if (!SLUG.test(lesson)) return res.status(400).end(); filter.lesson = lesson; }
  res.json(await store.list(filter));
});

app.post('/api/highlights', async (req, res) => {
  const user = userId(req, res); if (!user) return;
  const b = req.body ?? {};
  if (!SLUG.test(b.course ?? '') || !SLUG.test(b.lesson ?? '')) return res.status(400).json({ error: 'bad course/lesson' });
  const text = str(b.text, 4000).trim();
  if (!text) return res.status(400).json({ error: 'empty text' });
  const doc = {
    user, course: b.course, lesson: b.lesson, text,
    prefix: str(b.prefix, 80), suffix: str(b.suffix, 80),
    lessonTitle: str(b.lessonTitle, 200), note: str(b.note, 2000),
    color: ['yellow', 'green', 'blue', 'pink'].includes(b.color) ? b.color : 'yellow',
    createdAt: new Date().toISOString(),
  };
  res.status(201).json(await store.insert(doc));
});

app.patch('/api/highlights/:id', async (req, res) => {
  const user = userId(req, res); if (!user) return;
  const ok = await store.update(req.params.id, user, { note: str(req.body?.note, 2000) });
  res.status(ok ? 204 : 404).end();
});

app.delete('/api/highlights/:id', async (req, res) => {
  const user = userId(req, res); if (!user) return;
  res.status((await store.remove(req.params.id, user)) ? 204 : 404).end();
});

// ---- AI chat ------------------------------------------------------------
const hits = new Map(); // user -> timestamps, simple 20 req/min limit
function limited(user) {
  const now = Date.now();
  const recent = (hits.get(user) ?? []).filter(t => now - t < 60_000);
  recent.push(now); hits.set(user, recent);
  return recent.length > 20;
}

async function lessonText(course, lesson) {
  try { return (await readFile(path.join(ROOT, 'courses', course, 'lessons', `${lesson}.md`), 'utf8')).slice(0, 24_000); }
  catch { return ''; }
}

app.post('/api/chat', async (req, res) => {
  const user = userId(req, res); if (!user) return;
  if (limited(user)) return res.status(429).json({ error: 'Too many questions, wait a minute.' });
  const { course, lesson, selection, messages } = req.body ?? {};
  if (!SLUG.test(course ?? '') || !SLUG.test(lesson ?? '')) return res.status(400).json({ error: 'bad course/lesson' });
  if (!Array.isArray(messages) || !messages.length) return res.status(400).json({ error: 'no messages' });

  const history = messages.slice(-12)
    .filter(m => (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
    .map(m => ({ role: m.role, content: m.content.slice(0, 4000) }));
  const lessonMd = await lessonText(course, lesson);
  const system = [
    'You are a patient senior Java and Spring engineer tutoring a student on a course site.',
    'Target versions: Java 25, Spring Boot 4.2, Spring Framework 7.1, Hibernate 7.4, Jakarta EE 11, Spring Cloud 2026.0.',
    'Answer the question directly and briefly. Use short code examples in fenced ```java blocks when they help.',
    'Ground answers in the lesson below when relevant. If the question is unrelated to software, politely steer back.',
    'Never invent APIs; if unsure, say so.',
    `\n--- CURRENT LESSON (${course}/${lesson}) ---\n${lessonMd || '(lesson not written yet)'}`,
    selection ? `\n--- TEXT THE STUDENT SELECTED ---\n${String(selection).slice(0, 3000)}` : '',
  ].join('\n');

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.flushHeaders();
  const ctrl = new AbortController();
  res.on('close', () => ctrl.abort());
  try {
    for await (const delta of chatStream([{ role: 'system', content: system }, ...history], ctrl.signal)) {
      res.write(`data: ${JSON.stringify({ delta })}\n\n`);
    }
    res.write('data: {"done":true}\n\n');
  } catch (e) {
    if (!ctrl.signal.aborted) {
      console.error('[chat]', e.message);
      res.write(`data: ${JSON.stringify({ error: 'The AI tutor is unavailable right now. Try again shortly.' })}\n\n`);
    }
  }
  res.end();
});

// ---- static site --------------------------------------------------------
// Only the public parts of the folder are served (never server/ or .git).
app.use('/site', express.static(path.join(ROOT, 'site')));
app.use('/courses', express.static(path.join(ROOT, 'courses')));
app.get('/', (_req, res) => res.sendFile(path.join(ROOT, 'index.html')));

const port = Number(process.env.PORT) || 8000;
app.listen(port, () => console.log(`Course site on http://localhost:${port} (storage: ${store.kind})`));
