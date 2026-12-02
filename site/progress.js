// Completed lessons, quiz answers and interview practice, saved on the server so every browser sees the same.
// Loaded before app.js.
const Progress = (() => {
  const DAY = 86_400_000, SESSION = 20;
  const GAPS = [1, 3, 7, 16, 35]; // days until a known question comes back, by how often in a row it was known
  const api = (url, opts = {}) => fetch(url, { ...opts, headers: { 'Content-Type': 'application/json', 'X-User-Id': 'web' }, signal: AbortSignal.timeout(15_000) });
  const rows = new Map(); // 'kind|course|lesson|item' -> data
  const key = (kind, course, lesson, item = '') => `${kind}|${course}|${lesson}|${item}`;
  const get = (kind, course, lesson, item) => rows.get(key(kind, course, lesson, item));

  async function put(kind, course, lesson, data, item = '') {
    rows.set(key(kind, course, lesson, item), data);
    const r = await api('/api/progress', { method: 'PUT', body: JSON.stringify({ kind, course, lesson, item, data }) }).catch(() => null);
    return !!r?.ok;
  }

  // ---------- completed lessons ----------
  // Ticks are also kept in this browser, so one made while the server was down is sent on the next visit.
  const localDone = (course) => JSON.parse(localStorage.getItem(`done:${course}`) || '[]');
  function done(course) {
    const set = new Set(localDone(course));
    for (const k of rows.keys()) { const [kind, c, lesson] = k.split('|'); if (kind === 'done' && c === course) set.add(lesson); }
    return set;
  }
  function markDone(course, lesson) {
    localStorage.setItem(`done:${course}`, JSON.stringify([...new Set([...localDone(course), lesson])]));
    return put('done', course, lesson, { at: new Date().toISOString() });
  }

  async function load() {
    const r = await api('/api/progress').catch(() => null);
    if (!r?.ok) return;
    for (const p of await r.json()) rows.set(key(p.kind, p.course, p.lesson, p.item), p.data);
    for (const k of Object.keys(localStorage).filter(k => k.startsWith('done:'))) {
      const course = k.slice(5);
      for (const lesson of localDone(course)) if (!get('done', course, lesson)) put('done', course, lesson, { at: new Date().toISOString() });
    }
  }
  const ready = load().catch(e => console.error('progress not loaded', e));

  // short stable id for a question or a quiz, so edited content does not inherit old answers
  function hash(text) {
    let h = 0x811c9dc5;
    for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
    return (h >>> 0).toString(16);
  }

  // ---------- interview practice ----------
  const shuffle = (a) => { for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
  const cards = () => [...rows].filter(([k]) => k.startsWith('card|')).map(([k, data]) => { const [, course, lesson, id] = k.split('|'); return { course, lesson, id, data }; });

  // the next due time after a rating: missed comes back in 10 minutes, known after longer and longer gaps
  function rated(prev, knew, now = Date.now()) {
    const c = prev ?? { box: 0, seen: 0, missed: 0 };
    const box = knew ? Math.min(GAPS.length, c.box + 1) : 0;
    return { box, due: new Date(now + (knew ? GAPS[box - 1] * DAY : 10 * 60_000)).toISOString(), seen: c.seen + 1, missed: c.missed + (knew ? 0 : 1) };
  }

  // due questions first (weakest first), then new ones, at most three per lesson so topics mix
  async function buildSession(lessons) {
    const files = new Map();
    const questions = async (course, lesson) => {
      const k = `${course}/${lesson}`;
      if (!files.has(k)) files.set(k, await getJSON(`courses/${course}/interview/${lesson}.json`));
      return (files.get(k)?.questions ?? []).map(q => ({ course, lesson, id: hash(q.q), q }));
    };
    const inScope = new Set(lessons.map(l => `${l.course}/${l.lesson}`));
    const due = cards().filter(c => inScope.has(`${c.course}/${c.lesson}`) && c.data.due <= new Date().toISOString())
      .sort((a, b) => a.data.box - b.data.box || a.data.due.localeCompare(b.data.due));
    const out = [];
    for (const c of due) {
      if (out.length >= SESSION) break;
      const found = (await questions(c.course, c.lesson)).find(q => q.id === c.id);
      if (found) out.push(found);
    }
    for (const l of shuffle([...lessons])) {
      if (out.length >= SESSION) break;
      const fresh = (await questions(l.course, l.lesson)).filter(q => !get('card', q.course, q.lesson, q.id));
      out.push(...shuffle(fresh).slice(0, Math.min(3, SESSION - out.length)));
    }
    return out;
  }

  async function practicePage(app, courses) {
    await Promise.all(courses.map(c => loadWritten(c.slug)));
    const data = new Map(await Promise.all(courses.map(async c => [c.slug, await getJSON(`courses/${c.slug}/course.json`)])));
    const lessonsOf = (slug) => allLessons(data.get(slug)).filter(l => !l.special && available[`${slug}/${l.slug}`]).map(l => ({ course: slug, lesson: l.slug, title: l.title }));
    const finished = courses.flatMap(c => { const d = done(c.slug); return lessonsOf(c.slug).filter(l => d.has(l.lesson)); });
    const stats = () => {
      const all = cards(), now = new Date().toISOString();
      return `Practised ${all.length} questions &middot; ${all.filter(c => c.data.due <= now).length} due now &middot; ${all.filter(c => c.data.box >= 3).length} known well`;
    };
    app.innerHTML = `<div class="home practice"><h1>Interview Practice</h1>
      <p>Answer out loud, then check. Questions you miss come back sooner.</p>
      <div class="tools"><select id="pScope" aria-label="Questions from">
        <option value="done" ${finished.length ? 'selected' : 'disabled'}>Lessons I completed (${finished.length})</option>
        ${courses.filter(c => lessonsOf(c.slug).length).map(c => `<option value="${c.slug}">All of ${esc(c.title)}</option>`).join('')}</select>
        <button class="btn" id="pStart">Start</button></div>
      <p class="exp" id="pStats">${stats()}</p>
      <div id="pCard"></div></div>`;
    const area = app.querySelector('#pCard');
    app.querySelector('#pStart').onclick = async (e) => {
      const scope = app.querySelector('#pScope').value;
      e.target.disabled = true;
      area.innerHTML = '<p class="exp">Picking questions...</p>';
      const queue = await buildSession(scope === 'done' ? finished : lessonsOf(scope));
      e.target.disabled = false;
      e.target.textContent = 'Start again';
      run(area, queue, (c, l) => ({ course: data.get(c).title, lesson: allLessons(data.get(c)).find(x => x.slug === l)?.title ?? l }),
        () => { app.querySelector('#pStats').innerHTML = stats(); });
    };
  }

  function run(area, queue, titles, changed) {
    let at = 0, knewCount = 0, missedCount = 0, unsaved = false;
    const show = () => {
      const item = queue[at];
      if (!item) {
        area.innerHTML = `<div class="box"><p><b>${queue.length ? 'Session finished.' : 'Nothing to practise here right now.'}</b></p>
          ${queue.length ? `<p class="exp">Knew ${knewCount} &middot; missed ${missedCount}</p>` : '<p class="exp">Every question here is known and not yet due. Pick another course.</p>'}</div>`;
        return;
      }
      const t = titles(item.course, item.lesson);
      area.innerHTML = `<div class="box pcard">
        <p class="exp">${at + 1} / ${queue.length} &middot; ${esc(t.course)} &middot; <a href="#/${item.course}/${item.lesson}">${esc(t.lesson)}</a> <span class="pill">${esc(item.q.level || '')}</span></p>
        <div class="pq">${marked.parse(item.q.q)}</div>
        <button class="btn" id="pShow">Show answer</button>
        <div id="pAnswer" hidden>${marked.parse(item.q.answer)}${item.q.followUp ? `<p class="exp"><b>Likely follow-up:</b> ${marked.parseInline(item.q.followUp)}</p>` : ''}
          <div class="pbtns"><button class="btn ghost" data-knew="">Missed it</button><button class="btn" data-knew="1">Knew it</button></div></div>
        ${unsaved ? '<p class="exp">The last rating was not saved. Is the server running?</p>' : ''}</div>`;
      area.querySelector('#pShow').onclick = (e) => {
        e.target.hidden = true;
        area.querySelector('#pAnswer').hidden = false;
        area.querySelectorAll('pre code').forEach(b => hljs.highlightElement(b));
      };
      area.querySelectorAll('[data-knew]').forEach(b => b.onclick = async () => {
        const knew = !!b.dataset.knew;
        area.querySelectorAll('[data-knew]').forEach(x => (x.disabled = true));
        unsaved = !(await put('card', item.course, item.lesson, rated(get('card', item.course, item.lesson, item.id), knew), item.id));
        if (knew) knewCount++;
        else { missedCount++; if (!item.again) queue.push({ ...item, again: true }); } // once more before the session ends
        at++;
        changed();
        show();
      });
    };
    show();
  }

  const dueCount = () => { const now = new Date().toISOString(); return cards().filter(c => c.data.due <= now).length; };
  return { ready, done, markDone, get, put, hash, rated, practicePage, dueCount };
})();
