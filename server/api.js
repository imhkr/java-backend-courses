// The /api routes, written against the web Request/Response so the local server and Cloudflare run the same code.
import { chatStream } from './ai.js';

const SLUG = /^[a-z0-9-]{1,80}$/;
// The site has one owner, so every browser and both servers see the same highlights and chats.
export const OWNER = 'owner';
const COLORS = ['yellow', 'green', 'blue', 'pink', 'orange', 'purple', 'teal', 'red'];

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const empty = (status) => new Response(null, { status });
const str = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');

const hits = new Map(); // user -> recent chat questions; 20 a minute each
function limited(user) {
  const now = Date.now();
  const recent = (hits.get(user) ?? []).filter(t => now - t < 60_000);
  recent.push(now); hits.set(user, recent);
  return recent.length > 20;
}

async function readBody(request, max = 65_536) {
  if (Number(request.headers.get('content-length')) > max) return null;
  const text = await request.text();
  if (text.length > max) return null;
  try { return JSON.parse(text || '{}'); } catch { return null; }
}

const int = (v, max) => (Number.isInteger(v) && v >= 0 && v <= max ? v : 0);
// What each kind of progress may hold. Anything else sent is dropped.
const PROGRESS = {
  done: (d) => ({ at: str(d.at, 40) }),
  quiz: (d) => ({ sig: str(d.sig, 16), answers: (Array.isArray(d.answers) ? d.answers.slice(0, 40) : []).map(a => (Number.isInteger(a) && a >= 0 && a < 4 ? a : null)), best: int(d.best, 40), total: int(d.total, 40) }),
  card: (d) => ({ box: int(d.box, 5), due: str(d.due, 40), seen: int(d.seen, 1e6), missed: int(d.missed, 1e6) }),
};

// Drawing board items. Unknown types and fields are dropped.
const SHAPES = ['pen', 'line', 'arrow', 'rect', 'ellipse', 'text', 'note', 'diagram'];
const num = (v) => (Number.isFinite(v) ? Math.round(Math.max(-20_000, Math.min(20_000, v))) : 0);
export function cleanBoard(items) {
  if (!Array.isArray(items) || items.length > 600) return null;
  return items.filter(i => i && SHAPES.includes(i.type)).map(i => ({
    type: i.type, color: /^#[0-9a-f]{6}$/i.test(i.color) ? i.color : '#e7e7e7',
    x: num(i.x), y: num(i.y), w: num(i.w), h: num(i.h),
    ...(i.type === 'pen' && { pts: (Array.isArray(i.pts) ? i.pts.slice(0, 4000) : []).map(num) }),
    ...(str(i.text, 2000) && { text: str(i.text, 2000) }),
    ...(i.type === 'diagram' && { src: str(i.src, 6000) }),
  }));
}

async function board(request, { store }, user, key) {
  if (request.method === 'GET') return json(await store.getBoard(key));
  if (request.method === 'DELETE') { await store.clearBoard(key); return empty(204); }
  if (request.method === 'PUT') {
    const b = await readBody(request, 1_000_000);
    const items = b && cleanBoard(b.items);
    if (!items || !Number.isInteger(b.v) || b.v < 0) return json({ error: 'bad board (or too large)' }, 400);
    // v must match what the page loaded, so another device's drawing is never overwritten unseen
    return (await store.saveBoard(key, items, b.v)) ? json({ v: b.v + 1 }) : json({ error: 'changed elsewhere' }, 409);
  }
  return json({ error: 'not found' }, 404);
}

async function diagram(request, { lessonText }, user) {
  if (limited(user)) return json({ error: 'Too many requests, wait a minute.' }, 429);
  const b = await readBody(request);
  const prompt = str(b?.prompt, 1000).trim();
  if (!prompt || !SLUG.test(b.course ?? '') || !SLUG.test(b.lesson ?? '')) return json({ error: 'say what to draw' }, 400);
  const lessonMd = (await lessonText(b.course, b.lesson)).slice(0, 16_000);
  const system = [
    'You are an excellent teacher drawing one study diagram on a whiteboard for a Java backend student. A beginner must understand it in ten seconds without reading the source text.',
    'Before drawing, silently decide the ONE question the diagram answers (the most useful one in the request). Draw only what answers it.',
    'Leave out definitions, side remarks, reassurances and background facts: they are not boxes.',
    'At most 7 nodes. One reading direction, top to bottom (flowchart TD) unless it is a call sequence (sequenceDiagram).',
    'The first node states the question or starting point in plain words. For a choice, branch once from it and label every arrow with the condition for picking that branch.',
    'Every flowchart arrow has a short label that makes "box, label, box" read as a sentence. No dotted arrows. No arrows that only mean "related to".',
    'An arrow label says WHEN or WHY you take it and never repeats the words of the box it points to. Each end box says what you get, so choices can be compared.',
    'Node labels in double quotes, at most 6 words each, everyday words; keep real tool names such as jlink.',
    'No ";" inside sequence diagram text, no participant named after a keyword. Be technically accurate and invent nothing.',
    'Reply with exactly one ```mermaid code block and nothing else.',
    `\n--- LESSON (for accuracy only) ---\n${lessonMd}`,
  ].join('\n');
  let text = '';
  try { for await (const d of chatStream([{ role: 'system', content: system }, { role: 'user', content: `Draw: ${prompt}` }], request.signal)) text += d; }
  catch (e) { console.error('[diagram]', e.message); return json({ error: 'The AI is unavailable right now. Try again shortly.' }, 502); }
  const src = text.match(/```mermaid\s*([\s\S]*?)```/)?.[1].trim();
  return src ? json({ mermaid: src }) : json({ error: 'The AI did not return a diagram. Try rewording.' }, 502);
}

/** deps: { store, lessonText(course, lesson), waitUntil(promise) } */
export async function handleApi(request, deps) {
  try {
    return await route(request, deps);
  } catch (e) {
    console.error('[api]', e.message);
    return json({ error: 'server error' }, 500);
  }
}

async function route(request, deps) {
  const { store } = deps;
  const url = new URL(request.url);
  const { pathname } = url, method = request.method;
  // Another website cannot send this header without our permission, so it cannot act with a saved password.
  if (!request.headers.get('x-user-id')) return json({ error: 'missing X-User-Id' }, 400);
  const user = deps.user || OWNER; // set by the server after the password check, never by the page
  const course = url.searchParams.get('course') ?? '', lesson = url.searchParams.get('lesson') ?? '';

  const one = pathname.match(/^\/api\/highlights\/([A-Za-z0-9-]{1,64})$/);
  if (one && method === 'PATCH') {
    const b = await readBody(request);
    if (!b) return json({ error: 'bad body' }, 400);
    const set = {};
    if (typeof b.note === 'string') set.note = str(b.note, 2000);
    if (COLORS.includes(b.color)) set.color = b.color;
    if (!Object.keys(set).length) return json({ error: 'nothing to change' }, 400);
    return empty((await store.update(one[1], user, set)) ? 204 : 404);
  }
  if (one && method === 'DELETE') return empty((await store.remove(one[1], user)) ? 204 : 404);

  if (pathname === '/api/highlights' && method === 'GET') {
    const filter = { user };
    if (course) { if (!SLUG.test(course)) return empty(400); filter.course = course; }
    if (lesson) { if (!SLUG.test(lesson)) return empty(400); filter.lesson = lesson; }
    return json(await store.list(filter));
  }
  if (pathname === '/api/highlights' && method === 'POST') {
    const b = await readBody(request);
    if (!b || !SLUG.test(b.course ?? '') || !SLUG.test(b.lesson ?? '')) return json({ error: 'bad course/lesson' }, 400);
    const text = str(b.text, 4000).trim();
    if (!text) return json({ error: 'empty text' }, 400);
    return json(await store.insert({
      user, course: b.course, lesson: b.lesson, text,
      prefix: str(b.prefix, 80), suffix: str(b.suffix, 80),
      lessonTitle: str(b.lessonTitle, 200), note: str(b.note, 2000),
      color: COLORS.includes(b.color) ? b.color : 'yellow',
      createdAt: new Date().toISOString(),
    }), 201);
  }

  if (pathname === '/api/chat' && (method === 'GET' || method === 'DELETE')) {
    if (!SLUG.test(course) || !SLUG.test(lesson)) return json({ error: 'bad course/lesson' }, 400);
    const key = { user, course, lesson };
    if (method === 'GET') return json(await store.getChat(key));
    if (url.searchParams.has('index')) { // one message; role and length must still match what the page showed
      const index = Number(url.searchParams.get('index')), role = url.searchParams.get('role'), len = Number(url.searchParams.get('len'));
      if (!Number.isInteger(index) || index < 0) return json({ error: 'bad index' }, 400);
      return empty((await store.removeMessage(key, index, m => m.role === role && m.content.length === len)) ? 204 : 409);
    }
    await store.clearChat(key);
    return empty(204);
  }
  if (pathname === '/api/chat' && method === 'POST') return chat(request, deps, user);

  if (pathname === '/api/board') {
    if (!SLUG.test(course) || !SLUG.test(lesson)) return json({ error: 'bad course/lesson' }, 400);
    return board(request, deps, user, { user, course, lesson });
  }
  if (pathname === '/api/diagram' && method === 'POST') return diagram(request, deps, user);

  if (pathname === '/api/progress' && method === 'GET') return json(await store.listProgress(user));
  if (pathname === '/api/progress' && method === 'PUT') {
    const b = await readBody(request);
    const clean = b && Object.hasOwn(PROGRESS, b.kind) ? PROGRESS[b.kind] : null;
    const item = str(b?.item, 17);
    if (!clean || !SLUG.test(b.course ?? '') || !SLUG.test(b.lesson ?? '') || !/^[a-z0-9]{0,16}$/.test(item) || typeof b.data !== 'object' || !b.data) return json({ error: 'bad progress' }, 400);
    await store.putProgress({ user, kind: b.kind, course: b.course, lesson: b.lesson, item }, clean(b.data));
    return empty(204);
  }
  return json({ error: 'not found' }, 404);
}

async function chat(request, { store, lessonText, waitUntil }, user) {
  if (limited(user)) return json({ error: 'Too many questions, wait a minute.' }, 429);
  const body = await readBody(request);
  const { course, lesson, selection, messages } = body ?? {};
  if (!SLUG.test(course ?? '') || !SLUG.test(lesson ?? '')) return json({ error: 'bad course/lesson' }, 400);
  if (!Array.isArray(messages) || !messages.length) return json({ error: 'no messages' }, 400);

  const history = messages.slice(-12)
    .filter(m => (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
    .map(m => ({ role: m.role, content: m.content.slice(0, 4000) }));
  const lessonMd = (await lessonText(course, lesson)).slice(0, 24_000);
  const system = [
    'You are a staff-level software engineer with rare, deep expertise across the whole Java backend stack: the JVM, Core Java, Spring, Spring Boot, JPA and Hibernate, Spring Security, Spring Cloud, Spring AI, Kafka, Redis, SQL, Docker, Kubernetes and AWS. You have interviewed hundreds of candidates for senior roles at top tech companies.',
    'You are tutoring a student on a course site who is preparing for Java backend SDE and AI engineer interviews. Be precise and current; explain what really happens under the hood when it matters; when useful, name the follow-up an interviewer would ask next and the common wrong answer. Stay patient and clear.',
    'Do not claim to work for any named company.',
    'Target versions: Java 25, Spring Boot 4.2, Spring Framework 7.1, Hibernate 7.4, Jakarta EE 11, Spring Cloud 2026.0.',
    'Answer the question directly and briefly. Use short code examples in fenced ```java blocks when they help.',
    'Ground answers in the lesson below when relevant. If the question is unrelated to software, politely steer back.',
    'Never invent APIs; if unsure, say so.',
    'When a picture helps (a flow, a call sequence, an architecture, a lifecycle, a comparison), or the student asks for a diagram, add one diagram as a fenced ```mermaid block: flowchart, sequenceDiagram, classDiagram or stateDiagram-v2. The page renders mermaid as a real picture.',
    'Never draw diagrams with text characters, box-drawing characters, arrows in a ```text block or ASCII art: always use a ```mermaid block.',
    'Diagram rules: at most 12 nodes, short labels in double quotes in flowcharts, no ";" inside sequence diagram messages or notes, no participant named after a keyword (loop, alt, opt, end, par, note). Under the diagram, explain it in a few numbered lines.',
    `\n--- CURRENT LESSON (${course}/${lesson}) ---\n${lessonMd || '(lesson not written yet)'}`,
    selection ? `\n--- TEXT THE STUDENT SELECTED ---\n${String(selection).slice(0, 3000)}` : '',
  ].join('\n');

  const { readable, writable } = new TransformStream();
  const writer = writable.getWriter(), enc = new TextEncoder(), ctrl = new AbortController();
  // Writes are not awaited: a reader who left must not stall the save below.
  const send = (data) => writer.write(enc.encode(`data: ${JSON.stringify(data)}\n\n`)).catch(() => ctrl.abort());
  writer.closed.catch(() => ctrl.abort()); // the page closed or the connection dropped
  const answering = (async () => {
    let answer = '';
    try {
      const info = {};
      for await (const delta of chatStream([{ role: 'system', content: system }, ...history], ctrl.signal, info)) {
        answer += delta;
        send({ delta });
      }
      send({ done: true, model: info.route });
    } catch (e) {
      if (!ctrl.signal.aborted) {
        console.error('[chat]', e.message);
        send({ error: 'The AI tutor is unavailable right now. Try again shortly.' });
      }
    }
    // Saved here, not by the page, so a closed tab or a failed answer never loses what the reader asked.
    const question = history.at(-1);
    if (question?.role === 'user') {
      await store.appendChat({ user, course, lesson }, answer ? [question, { role: 'assistant', content: answer }] : [question])
        .catch(e => console.error('[chat save]', e.message));
    }
    await writer.close().catch(() => {});
  })();
  waitUntil(answering);
  return new Response(readable, { headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' } });
}
