const app = document.getElementById('app');
const cache = {};
mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', theme: 'base', sequence: { useMaxWidth: false, wrap: true }, themeVariables: {
  darkMode: true, background: '#0d0d0d', fontFamily: 'ui-monospace, Menlo, monospace', fontSize: '14px',
  primaryColor: '#38bdf8', primaryTextColor: '#04121c', nodeTextColor: '#04121c', primaryBorderColor: '#38bdf8', lineColor: '#38bdf8',
  secondaryColor: '#38bdf8', tertiaryColor: '#0b1620', tertiaryTextColor: '#d4d4d4', textColor: '#d4d4d4',
  clusterBkg: '#0b1620', clusterBorder: '#38bdf8', actorBkg: '#0ea5e9', actorTextColor: '#04121c',
  signalColor: '#38bdf8', signalTextColor: '#d4d4d4', noteBkgColor: '#0369a1', noteTextColor: '#ffffff', edgeLabelBackground: '#0d0d0d' } });
// Lesson, quiz and chat text is model or author written: never let raw HTML or javascript: links through.
marked.use({ renderer: { html: ({ text }) => text.replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c])) },
  walkTokens: t => { if ((t.type === 'link' || t.type === 'image') && /^\s*(javascript|data|vbscript):/i.test(t.href)) t.href = '#'; } });

const getJSON = async (p) => cache[p] ??= fetch(p).then(r => (r.ok ? r.json() : null));
const getText = (p) => fetch(p).then(r => (r.ok ? r.text() : null));
const esc = (s) => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const pad = (n) => String(n).padStart(2, '0');

const ui = { view: localStorage.getItem('view') || 'grid', chapter: 'all', diff: 'all', q: '' };

// courses/<course>/written.json (made by docs/validate.py) lists the lessons that have content.
const available = {};
async function loadWritten(c) {
  for (const slug of ['course-roadmap', ...((await getJSON(`courses/${c}/written.json`)) || [])]) available[`${c}/${slug}`] = true;
}

const allLessons = (course) => course.chapters.flatMap(ch => ch.lessons.map(l => ({ ...l, chapter: ch })));

async function route() {
  const [path, query] = location.hash.replace(/^#\/?/, '').split('?');
  const params = new URLSearchParams(query || '');
  const parts = path.split('/').filter(Boolean);
  Features.leave();
  Study.clearReveal();
  await Progress.ready;
  if (!parts.length) return home();
  if (parts[0] === 'practice') return Progress.practicePage(app, await getJSON('courses/index.json'));
  if (parts[0] === 'highlights') return Features.highlightsPage(app, await getJSON('courses/index.json'));
  if (parts[0] === 'search') return Study.searchPage(app, await getJSON('courses/index.json'), params.get('q') || '');
  if (parts[0] === 'revise') return Study.revisePage(app, await getJSON('courses/index.json'), parts[1], (url) => fetch(url, { headers: { 'X-User-Id': 'web' } }));
  const course = await getJSON(`courses/${parts[0]}/course.json`);
  if (!course) return (app.innerHTML = '<div class="home"><h1>Course not found</h1></div>');
  const lesson = parts[1] || 'course-roadmap';
  await loadWritten(course.slug);
  if (lesson === 'course-roadmap') return roadmap(course);
  return lessonPage(course, lesson, params);
}

// The learning path: courses/index.json lists the courses in study order, each with its stage.
const STAGES = {
  1: ['Foundations', 'The language, the build tools, SQL and the web. Everything later builds on these.'],
  2: ['Spring core', 'Build real services: the container, Boot, persistence, security and tests.'],
  3: ['Design and data at scale', 'The patterns interviewers ask about, caching and messaging.'],
  4: ['Distributed systems and AI', 'Microservices with Spring Cloud, and LLM features with Spring AI.'],
  5: ['Ship and run it', 'Linux, containers, Kubernetes, CI/CD, observability and the cloud.'],
};

async function home() {
  const idx = await getJSON('courses/index.json');
  const stats = idx.map(c => ({ c, done: Math.min(Progress.done(c.slug).size, c.lessons) }));
  const total = idx.reduce((s, c) => s + c.lessons, 0), doneAll = stats.reduce((s, x) => s + x.done, 0);
  const pct = Math.round((doneAll / total) * 100);
  let last = null;
  try { last = JSON.parse(localStorage.getItem('last')); } catch { /* none yet */ }
  const next = stats.find(x => x.done < x.c.lessons)?.c ?? idx[0];
  const cont = last?.course && idx.some(c => c.slug === last.course)
    ? { href: `#/${last.course}/${last.lesson}`, label: 'Continue where you left off', title: last.title, sub: last.courseTitle }
    : { href: `#/${next.slug}`, label: doneAll ? 'Next course' : 'Start here', title: next.title, sub: next.description };
  const due = Progress.dueCount();
  let n = 0;
  const card = ({ c, done }) => {
    const p = Math.round((done / c.lessons) * 100);
    return `<a class="pathcard ${p === 100 ? 'complete' : ''}" href="#/${c.slug}">
      <div class="pc-top"><span class="pc-num">${pad(++n)}</span>${p === 100 ? '<span class="pill ok">Completed</span>' : done ? `<span class="pill">${p}%</span>` : ''}</div>
      <h3>${esc(c.title)}</h3><p>${esc(c.description)}</p>
      <div class="pc-meta"><span>${c.chapters} chapters</span><span>${c.lessons} lessons</span>${done ? `<span>${done} done</span>` : ''}</div>
      <div class="bar"><i style="width:${p}%"></i></div></a>`;
  };
  const stages = Object.entries(STAGES).map(([s, [name, why]]) => {
    const list = stats.filter(x => x.c.stage === Number(s));
    if (!list.length) return '';
    const sd = list.reduce((a, x) => a + x.done, 0), st = list.reduce((a, x) => a + x.c.lessons, 0);
    return `<section class="stage"><div class="stage-head"><span class="stage-no">Stage ${s}</span><h2>${name}</h2><span class="stage-count">${sd} / ${st} lessons</span></div>
      <p class="stage-why">${why}</p><div class="pathgrid">${list.map(card).join('')}</div></section>`;
  }).join('');
  const rest = stats.filter(x => !STAGES[x.c.stage]); // a course added without a stage still shows
  app.innerHTML = `<div class="home dash">
    <section class="dash-hero"><div><h1>Java Backend Path</h1>
      <p>From Core Java to Spring, data, microservices, AI and production. Follow the stages in order, or jump to what you need.</p></div>
      <div class="hero-stats"><div class="ring" style="--p:${pct}" role="img" aria-label="${pct}% of all lessons done"><b>${pct}%</b><span>done</span></div>
        <div><b>${doneAll}</b> of ${total} lessons<br><span>${idx.length} courses &middot; 5 stages</span></div></div></section>
    <div class="dash-actions">
      <a class="box startbtn" href="${cont.href}"><div class="play">&#9654;</div><div class="cont"><small>${cont.label}</small>${esc(cont.title)}<span class="sub">${esc(cont.sub || '')}</span></div></a>
      <a class="box practicebtn" href="#/practice"><b>${due}</b><div><small>Interview practice</small>${due ? `${due} question${due > 1 ? 's' : ''} due` : 'Answer questions out loud'}</div></a>
    </div>
    ${stages}${rest.length ? `<section class="stage"><div class="stage-head"><h2>More courses</h2></div><div class="pathgrid">${rest.map(card).join('')}</div></section>` : ''}</div>`;
}

function sidebar(course, active) {
  const done = Progress.done(course.slug);
  const lessons = allLessons(course).filter(x => !x.special);
  const nDone = lessons.filter(x => done.has(x.slug)).length;
  const pct = Math.round((nDone / lessons.length) * 100);
  return `<aside class="side">
    <button class="sidetoggle" aria-label="Show or hide sidebar" title="Show or hide sidebar" aria-expanded="${!document.body.classList.contains('side-closed')}"><svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 6l-6 6 6 6"/></svg></button>
    <a class="back" href="#/">&larr; Back to Home</a>
    <h2>${esc(course.title)}</h2>
    <div class="pct"><b>${pct}%</b><span>${nDone}/${lessons.length}</span></div>
    <div class="bar"><i style="width:${pct}%"></i></div>
    <input class="search" id="sideSearch" placeholder="Search chapters...">
    ${course.chapters.map(ch => {
      const open = ch.lessons.some(l => l.slug === active) || ch.number === 0;
      const n = ch.lessons.filter(l => done.has(l.slug)).length;
      return `<details class="ch ${n === ch.lessons.length ? 'complete' : ''}" ${open ? 'open' : ''}><summary>${pad(ch.number)}. ${esc(ch.title)}<span>${n}/${ch.lessons.length}</span></summary>
        ${ch.lessons.map(l => `<a href="#/${course.slug}/${l.slug}" data-t="${esc(l.title.toLowerCase())}"
          class="${l.slug === active ? 'active' : ''} ${done.has(l.slug) ? 'done' : ''} ${l.special ? 'special' : ''}">${esc(l.title)}</a>`).join('')}</details>`;
    }).join('')}
  </aside>`;
}

// The collapsed sidebar is a class on <body>, so it survives every page render and reload.
document.body.classList.toggle('side-closed', localStorage.getItem('side') === 'closed');
app.addEventListener('click', e => {
  const b = e.target.closest('.sidetoggle'); if (!b) return;
  const closed = document.body.classList.toggle('side-closed');
  b.setAttribute('aria-expanded', !closed);
  localStorage.setItem('side', closed ? 'closed' : 'open');
});

function bindSearch() {
  const s = document.getElementById('sideSearch');
  s?.addEventListener('input', () => {
    const q = s.value.toLowerCase();
    document.querySelectorAll('.ch a').forEach(a => (a.style.display = a.dataset.t.includes(q) ? '' : 'none'));
    document.querySelectorAll('.ch').forEach(d => { if (q) d.open = true; });
  });
}

function roadmap(course) {
  const done = Progress.done(course.slug);
  const lessons = allLessons(course).filter(x => !x.special);
  const next = lessons.find(l => !done.has(l.slug) && available[`${course.slug}/${l.slug}`]) || lessons[0];
  const nDone = lessons.filter(x => done.has(x.slug)).length;
  const pct = Math.round((nDone / lessons.length) * 100);
  const chapters = course.chapters.filter(ch => ch.number > 0 && (ui.chapter === 'all' || String(ch.number) === ui.chapter));
  const body = chapters.map(ch => {
    const ls = ch.lessons.filter(l => (ui.diff === 'all' || l.difficulty === ui.diff) && l.title.toLowerCase().includes(ui.q));
    if (!ls.length) return '';
    const n = ch.lessons.filter(l => done.has(l.slug)).length;
    const items = ls.map(l => {
      const ok = available[`${course.slug}/${l.slug}`];
      const num = pad(ch.lessons.indexOf(l) + 1);
      const tag = done.has(l.slug) ? 'Done' : ok ? l.difficulty : 'Coming soon';
      if (ui.view === 'list') return `<a class="row" href="#/${course.slug}/${l.slug}"><span>${num} &nbsp; ${esc(l.title)}</span><span class="pill ${ok ? '' : 'soon'}">${tag}</span></a>`;
      return `<a class="card ${done.has(l.slug) ? 'done' : ''}" href="#/${course.slug}/${l.slug}">
        <div class="thumb"><span class="num">${num}</span>${ok ? `<img src="courses/${course.slug}/thumbs/${l.slug}.svg" alt="" onerror="this.remove()">` : ''}</div>
        <div class="t"><span>${esc(l.title)}</span><span class="pill ${ok ? '' : 'soon'}">${tag}</span></div></a>`;
    }).join('');
    return `<div class="chap"><span class="n">${pad(ch.number)}</span>${esc(ch.title)}
      <span class="mini"><div class="bar" style="margin:0"><i style="width:${(n / ch.lessons.length) * 100}%"></i></div></span>
      <span class="pill">${n}/${ch.lessons.length}</span></div><div class="${ui.view === 'grid' ? 'grid' : 'list'}">${items}</div>`;
  }).join('');

  app.innerHTML = `<div class="layout">${sidebar(course, 'course-roadmap')}<main class="main">
    <div class="start">
      <a class="box startbtn" href="#/${course.slug}/${next.slug}"><div class="play">&#9654;</div><div><small>${nDone ? 'Continue learning' : 'Start learning'}</small>${esc(next.title)}</div></a>
      <div class="box prog"><b>${pct}%</b> complete <span style="float:right;color:var(--muted)">${nDone} of ${lessons.length} lessons done</span>
        <div class="bar"><i style="width:${pct}%"></i></div></div>
    </div>
    <div class="tools">
      <input class="search" id="mainSearch" style="flex:1;min-width:200px" placeholder="Search chapters and sections..." value="${esc(ui.q)}">
      <button data-v="list" class="${ui.view === 'list' ? 'on' : ''}">List</button><button data-v="grid" class="${ui.view === 'grid' ? 'on' : ''}">Grid</button><a class="toolbtn" href="#/revise/${course.slug}">Revision sheet</a>
    </div>
    <div class="tools">
      <select id="fch"><option value="all">All Chapters</option>${course.chapters.filter(c => c.number).map(c => `<option value="${c.number}" ${ui.chapter == c.number ? 'selected' : ''}>${pad(c.number)} ${esc(c.title)}</option>`).join('')}</select>
      <select id="fdf">${['all', 'Beginner', 'Intermediate', 'Advanced'].map(d => `<option value="${d}" ${ui.diff === d ? 'selected' : ''}>${d === 'all' ? 'All Difficulty' : d}</option>`).join('')}</select>
    </div>${body}</main></div>`;

  bindSearch();
  const rerender = () => roadmap(course);
  document.querySelectorAll('[data-v]').forEach(b => b.onclick = () => { ui.view = b.dataset.v; localStorage.setItem('view', ui.view); rerender(); });
  document.getElementById('fch').onchange = e => { ui.chapter = e.target.value; rerender(); };
  document.getElementById('fdf').onchange = e => { ui.diff = e.target.value; rerender(); };
  const ms = document.getElementById('mainSearch');
  ms.oninput = () => { ui.q = ms.value.toLowerCase(); const pos = ms.selectionStart; rerender(); const n = document.getElementById('mainSearch'); n.focus(); n.setSelectionRange(pos, pos); };
}

async function lessonPage(course, slug, params) {
  const list = allLessons(course);
  const i = list.findIndex(x => x.slug === slug);
  if (i < 0) return (location.hash = `#/${course.slug}`);
  const l = list[i], prev = list[i - 1], next = list[i + 1];
  const md = available[`${course.slug}/${slug}`] ? await getText(`courses/${course.slug}/lessons/${slug}.md`) : null;
  const quiz = md ? await getJSON(`courses/${course.slug}/quizzes/${slug}.json`) : null;

  const html = md ? marked.parse(md) : `<h1>${esc(l.title)}</h1><p class="soonbox">This lesson is not written yet.</p>`;
  const interview = md ? await getJSON(`courses/${course.slug}/interview/${slug}.json`) : null;
  const mins = md ? Math.max(1, Math.round(md.split(/\s+/).length / 220)) : 0;
  const head = `$&<p><span class="pill">${mins} min read</span></p><img class="hero" src="courses/${course.slug}/thumbs/${slug}.svg" alt="" onerror="this.remove()">`;
  const shown = md ? html.replace(/<\/h1>/, head) : html;
  app.innerHTML = `<div class="layout">${sidebar(course, slug)}<main class="main"><article>
    <div style="color:var(--muted);font-size:13px">${pad(l.chapter.number)}. ${esc(l.chapter.title)} &middot; ${l.difficulty}</div>
    <div id="lessonBody">${shown}</div>
    ${interview ? interviewSection(interview) : ''}
    ${quiz ? `<section class="quiz" id="quiz"><h2>${esc(quiz.title)}</h2><p class="exp">${quiz.questions.length} questions</p></section>` : ''}
    <div class="pager">
      ${prev ? `<a class="btn ghost" href="#/${course.slug}/${prev.slug}">&larr; ${esc(prev.title)}</a>` : '<span></span>'}
      ${md ? `<button class="btn" id="markDone">${Progress.done(course.slug).has(slug) ? 'Completed ✓' : 'Mark as complete'}</button>` : ''}
      ${next ? `<a class="btn ghost" href="#/${course.slug}/${next.slug}">${esc(next.title)} &rarr;</a>` : '<span></span>'}
    </div></article></main></div>`;
  window.scrollTo(0, 0);
  bindSearch();

  // marked emits mermaid blocks as <pre><code class="language-mermaid">.
  document.querySelectorAll('code.language-mermaid').forEach(c => {
    const d = document.createElement('div'); d.className = 'mermaid'; d.textContent = c.textContent; c.parentElement.replaceWith(d);
  });
  await mermaid.run({ querySelector: '.mermaid' }).catch(console.error);
  document.querySelectorAll('article pre code').forEach(b => hljs.highlightElement(b));

  const btn = document.getElementById('markDone');
  // update the tick and progress in place: the reader stays at the end of the article
  if (btn) btn.onclick = () => {
    Progress.markDone(course.slug, slug);
    document.querySelector('.side').outerHTML = sidebar(course, slug);
    bindSearch();
    btn.textContent = 'Completed ✓';
  };
  if (quiz) renderQuiz(quiz, course.slug, slug);
  if (md) {
    Features.onLesson(course.slug, slug, l.title);
    if (params?.get('s') || params?.get('q')) Study.reveal(params); // opened from search
    try { localStorage.setItem('last', JSON.stringify({ course: course.slug, lesson: slug, title: l.title, courseTitle: course.title })); } catch { /* storage blocked */ }
  }
}

function interviewSection(data) {
  return `<section class="interview"><h2>Interview Questions</h2><p class="exp">Answer out loud first, then open the model answer.</p>
    ${data.questions.map((q, i) => `<details class="q"><summary><b>Q${i + 1}.</b> ${marked.parseInline(q.q)} <span class="pill">${esc(q.level || '')}</span></summary>
      <div class="a">${marked.parse(q.answer)}${q.followUp ? `<p class="exp"><b>Likely follow-up:</b> ${marked.parseInline(q.followUp)}</p>` : ''}</div></details>`).join('')}</section>`;
}

function renderQuiz(quiz, course, slug) {
  const root = document.getElementById('quiz');
  const box = document.createElement('div'); box.className = 'q'; root.append(box);
  const n = quiz.questions.length;
  // answers are kept per lesson; a rewritten quiz starts fresh
  const sig = Progress.hash(quiz.questions.map(q => q.q).join('\n'));
  const saved = Progress.get('quiz', course, slug);
  const mine = saved?.sig === sig ? saved : null;
  let picked = Array.from({ length: n }, (_, i) => mine?.answers[i] ?? null), best = mine?.best ?? 0;
  const scoreNow = () => picked.filter((p, k) => p === quiz.questions[k].answer).length;
  const save = () => Progress.put('quiz', course, slug, { sig, answers: picked, best, total: n });
  const show = (i) => {
    const q = quiz.questions[i], done = picked[i] !== null;
    box.innerHTML = `<p class="exp">${i + 1} / ${n} &middot; Score ${scoreNow()}${best ? ` &middot; Best ${best}/${n}` : ''}${picked.some(p => p !== null) ? ' &middot; <button class="link" data-retake>Retake</button>' : ''}</p><p>${marked.parseInline(q.q)}</p>
      ${q.options.map((o, k) => `<button class="opt ${done && k === q.answer ? 'right' : done && k === picked[i] ? 'wrong' : ''}" data-k="${k}"><b>${'ABCD'[k]}</b> ${marked.parseInline(o)}</button>`).join('')}
      ${done ? `<p class="exp">${marked.parseInline(q.explanation)}</p>` : ''}
      <div class="pager"><button class="btn ghost" data-go="${i - 1}" ${i ? '' : 'disabled'}>Previous</button>
      <button class="btn" data-go="${i + 1}" ${i < n - 1 ? '' : 'disabled'}>Next</button></div>`;
    box.querySelectorAll('.opt').forEach(el => (el.onclick = () => { if (!done) { picked[i] = +el.dataset.k; best = Math.max(best, scoreNow()); save(); show(i); } }));
    box.querySelector('[data-retake]')?.addEventListener('click', () => { picked = picked.map(() => null); save(); show(0); }); // best score stays
    box.querySelectorAll('[data-go]').forEach(el => (el.onclick = () => show(+el.dataset.go)));
  };
  show(Math.max(0, picked.indexOf(null))); // continue where the reader stopped
}

// Text size for reading areas, kept per browser. Scales text, code and diagrams together.
const SIZES = [0.85, 0.92, 1, 1.1, 1.2, 1.32, 1.45], NORMAL = 2;
let size = NORMAL;
try { const v = localStorage.getItem('textSize'), s = Number(v); if (v !== null && Number.isInteger(s) && SIZES[s]) size = s; } catch { /* storage blocked */ }
function applySize() {
  document.documentElement.style.setProperty('--read-zoom', SIZES[size]);
  document.getElementById('fontNow').textContent = `${Math.round(SIZES[size] * 100)}%`;
  document.querySelector('[data-font="-1"]').disabled = size === 0;
  document.querySelector('[data-font="1"]').disabled = size === SIZES.length - 1;
  try { localStorage.setItem('textSize', size); } catch { /* storage blocked */ }
}
document.querySelector('.fontctl').addEventListener('click', e => {
  const b = e.target.closest('[data-font]'); if (!b) return;
  const step = Number(b.dataset.font);
  size = step ? Math.min(SIZES.length - 1, Math.max(0, size + step)) : NORMAL;
  applySize();
});
applySize();

// Focus mode: only the lesson and the Ask AI button, full screen where the browser allows it. F toggles, Esc leaves.
const focusBtn = document.getElementById('focusBtn');
const focusOn = () => document.body.classList.contains('focus');
function setFocus(on) {
  document.body.classList.toggle('focus', on);
  focusBtn.setAttribute('aria-pressed', on);
  focusBtn.textContent = on ? 'Exit focus' : 'Focus';
  if (on && !document.fullscreenElement) document.documentElement.requestFullscreen?.().catch(() => {}); // not on iPhone: the page still goes plain
  if (!on && document.fullscreenElement) document.exitFullscreen?.().catch(() => {});
}
focusBtn.addEventListener('click', () => setFocus(!focusOn()));
document.addEventListener('fullscreenchange', () => { if (!document.fullscreenElement && focusOn()) setFocus(false); });
document.addEventListener('keydown', e => {
  if (e.metaKey || e.ctrlKey || e.altKey || e.target.closest?.('input,textarea,select,[contenteditable]')) return;
  if (e.key === 'f' || e.key === 'F') setFocus(!focusOn());
  else if (e.key === '/') { e.preventDefault(); if (!location.hash.startsWith('#/search')) location.hash = '#/search'; else document.getElementById('fullSearch')?.focus(); }
  else if (e.key === 'Escape' && focusOn()) setFocus(false);
});

window.addEventListener('hashchange', route);
route();
