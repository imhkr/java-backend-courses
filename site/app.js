const app = document.getElementById('app');
const cache = {};
mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', theme: 'base', themeVariables: {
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

const doneKey = (c) => `done:${c}`;
const getDone = (c) => new Set(JSON.parse(localStorage.getItem(doneKey(c)) || '[]'));
const setDone = (c, slug) => { const s = getDone(c); s.add(slug); localStorage.setItem(doneKey(c), JSON.stringify([...s])); };
const ui = { view: localStorage.getItem('view') || 'grid', chapter: 'all', diff: 'all', q: '' };

// courses/<course>/written.json (made by docs/validate.py) lists the lessons that have content.
const available = {};
async function loadWritten(c) {
  for (const slug of ['course-roadmap', ...((await getJSON(`courses/${c}/written.json`)) || [])]) available[`${c}/${slug}`] = true;
}

const allLessons = (course) => course.chapters.flatMap(ch => ch.lessons.map(l => ({ ...l, chapter: ch })));

async function route() {
  const parts = location.hash.replace(/^#\/?/, '').split('/').filter(Boolean);
  Features.leave();
  if (!parts.length) return home();
  if (parts[0] === 'highlights') return Features.highlightsPage(app, await getJSON('courses/index.json'));
  const course = await getJSON(`courses/${parts[0]}/course.json`);
  if (!course) return (app.innerHTML = '<div class="home"><h1>Course not found</h1></div>');
  const lesson = parts[1] || 'course-roadmap';
  await loadWritten(course.slug);
  if (lesson === 'course-roadmap') return roadmap(course);
  return lessonPage(course, lesson);
}

async function home() {
  const idx = await getJSON('courses/index.json');
  app.innerHTML = `<div class="home"><h1>Java Backend Courses</h1>
    <p>Spring, Spring Boot, JPA and Hibernate, and Spring Cloud microservices. Learn in order, or jump to a chapter.</p>
    ${idx.map(c => `<a class="box ccard" href="#/${c.slug}"><h3>${esc(c.title)}</h3><p>${esc(c.description)}</p>
      <span class="pill">${c.chapters} chapters</span> <span class="pill">${c.lessons} lessons</span></a>`).join('')}</div>`;
}

function sidebar(course, active) {
  const done = getDone(course.slug);
  const lessons = allLessons(course).filter(x => !x.special);
  const nDone = lessons.filter(x => done.has(x.slug)).length;
  const pct = Math.round((nDone / lessons.length) * 100);
  return `<aside class="side">
    <a class="back" href="#/">&larr; Back to Home</a>
    <h2>${esc(course.title)}</h2>
    <div class="pct"><b>${pct}%</b><span>${nDone}/${lessons.length}</span></div>
    <div class="bar"><i style="width:${pct}%"></i></div>
    <input class="search" id="sideSearch" placeholder="Search chapters...">
    ${course.chapters.map(ch => {
      const open = ch.lessons.some(l => l.slug === active) || ch.number === 0;
      const n = ch.lessons.filter(l => done.has(l.slug)).length;
      return `<details class="ch" ${open ? 'open' : ''}><summary>${pad(ch.number)}. ${esc(ch.title)}<span>${n}/${ch.lessons.length}</span></summary>
        ${ch.lessons.map(l => `<a href="#/${course.slug}/${l.slug}" data-t="${esc(l.title.toLowerCase())}"
          class="${l.slug === active ? 'active' : ''} ${done.has(l.slug) ? 'done' : ''}">${esc(l.title)}</a>`).join('')}</details>`;
    }).join('')}
  </aside>`;
}

function bindSearch() {
  const s = document.getElementById('sideSearch');
  s?.addEventListener('input', () => {
    const q = s.value.toLowerCase();
    document.querySelectorAll('.ch a').forEach(a => (a.style.display = a.dataset.t.includes(q) ? '' : 'none'));
    document.querySelectorAll('.ch').forEach(d => { if (q) d.open = true; });
  });
}

function roadmap(course) {
  const done = getDone(course.slug);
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
      <div class="box prog"><b>${pct}%</b> complete <span style="float:right;color:var(--muted)">${nDone} of ${lessons.length} chapters done</span>
        <div class="bar"><i style="width:${pct}%"></i></div></div>
    </div>
    <div class="tools">
      <input class="search" id="mainSearch" style="flex:1;min-width:200px" placeholder="Search chapters and sections..." value="${esc(ui.q)}">
      <button data-v="list" class="${ui.view === 'list' ? 'on' : ''}">List</button><button data-v="grid" class="${ui.view === 'grid' ? 'on' : ''}">Grid</button>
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

async function lessonPage(course, slug) {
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
      ${md ? `<button class="btn" id="markDone">${getDone(course.slug).has(slug) ? 'Completed ✓' : 'Mark as complete'}</button>` : ''}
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
  if (btn) btn.onclick = () => { setDone(course.slug, slug); lessonPage(course, slug); };
  if (quiz) renderQuiz(quiz);
  if (md) Features.onLesson(course.slug, slug, l.title);
}

function interviewSection(data) {
  return `<section class="interview"><h2>Interview Questions</h2><p class="exp">Answer out loud first, then open the model answer.</p>
    ${data.questions.map((q, i) => `<details class="q"><summary><b>Q${i + 1}.</b> ${marked.parseInline(q.q)} <span class="pill">${esc(q.level || '')}</span></summary>
      <div class="a">${marked.parse(q.answer)}${q.followUp ? `<p class="exp"><b>Likely follow-up:</b> ${marked.parseInline(q.followUp)}</p>` : ''}</div></details>`).join('')}</section>`;
}

function renderQuiz(quiz) {
  const root = document.getElementById('quiz');
  const picked = [];
  const box = document.createElement('div'); box.className = 'q'; root.append(box);
  const n = quiz.questions.length;
  const show = (i) => {
    const q = quiz.questions[i], done = picked[i] !== undefined;
    const score = picked.filter((p, k) => p !== undefined && p === quiz.questions[k].answer).length;
    box.innerHTML = `<p class="exp">${i + 1} / ${n} &middot; Score ${score}</p><p>${marked.parseInline(q.q)}</p>
      ${q.options.map((o, k) => `<button class="opt ${done && k === q.answer ? 'right' : done && k === picked[i] ? 'wrong' : ''}" data-k="${k}"><b>${'ABCD'[k]}</b> ${marked.parseInline(o)}</button>`).join('')}
      ${done ? `<p class="exp">${marked.parseInline(q.explanation)}</p>` : ''}
      <div class="pager"><button class="btn ghost" data-go="${i - 1}" ${i ? '' : 'disabled'}>Previous</button>
      <button class="btn" data-go="${i + 1}" ${i < n - 1 ? '' : 'disabled'}>Next</button></div>`;
    box.querySelectorAll('.opt').forEach(el => (el.onclick = () => { if (!done) { picked[i] = +el.dataset.k; show(i); } }));
    box.querySelectorAll('[data-go]').forEach(el => (el.onclick = () => show(+el.dataset.go)));
  };
  show(0);
}

window.addEventListener('hashchange', route);
route();
