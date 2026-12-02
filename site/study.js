// Full-text search over every lesson, and the revision sheet (highlights and notes of one course, printable).
// Loaded before app.js; app.js routes #/search and #/revise to these pages.
const Study = (() => {
  const escS = (s) => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  // ---------- search ----------
  let index = null; // loaded on the first search, then kept
  const loadIndex = () => (index ??= fetch('courses/search-index.json').then(r => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
    .then(list => list.map(l => ({ ...l, s: l.s.map(([h, t]) => ({ h, t, low: `${h}\n${t}`.toLowerCase() })) })))
    .catch(e => { index = null; throw e; }));

  // "exact phrase" in quotes, otherwise every word must appear in the same section
  function terms(q) {
    const phrase = q.match(/^"(.+)"$/);
    return (phrase ? [phrase[1]] : q.split(/\s+/)).map(t => t.trim().toLowerCase()).filter(t => t.length > 1);
  }
  const count = (hay, t) => { let n = 0, i = 0; while ((i = hay.indexOf(t, i)) >= 0 && n < 20) { n++; i += t.length; } return n; };

  function run(lessons, q) {
    const ts = terms(q);
    if (!ts.length) return [];
    const out = [];
    for (const l of lessons) {
      const title = l.t.toLowerCase();
      const hits = l.s.filter(s => ts.every(t => s.low.includes(t)));
      if (!hits.length) continue;
      const scored = hits.map(s => ({ s, score: ts.reduce((a, t) => a + (s.h.toLowerCase().includes(t) ? 6 : 0) + Math.min(count(s.low, t), 6), 0) }))
        .sort((a, b) => b.score - a.score);
      out.push({ l, best: scored[0].s, sections: hits.length,
        score: scored[0].score + ts.reduce((a, t) => a + (title.includes(t) ? 15 : 0), 0) + Math.min(hits.length, 5) });
    }
    return out.sort((a, b) => b.score - a.score).slice(0, 60);
  }

  function snippet(text, ts) {
    const low = text.toLowerCase();
    const at = Math.max(0, Math.min(...ts.map(t => { const i = low.indexOf(t); return i < 0 ? Infinity : i; })));
    const from = Math.max(0, at - 90), to = Math.min(text.length, at + 200);
    let s = escS(text.slice(from, to));
    for (const t of ts) s = s.replace(new RegExp(escS(t).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), m => `<mark class="sr">${m}</mark>`);
    return `${from ? '… ' : ''}${s}${to < text.length ? ' …' : ''}`;
  }

  async function searchPage(app, courses, q = '') {
    const titles = Object.fromEntries(courses.map(c => [c.slug, c.title]));
    app.innerHTML = `<div class="home searchpage"><h1>Search all lessons</h1>
      <input class="search big" id="fullSearch" type="search" placeholder='Search 588 lessons: @Transactional, deadlock, "connection pool"...' value="${escS(q)}" autocomplete="off" aria-label="Search all lessons">
      <p class="exp" id="searchInfo">Every word must appear in the same section. Put a phrase in quotes to match it exactly. Press / anywhere to search.</p>
      <div id="searchResults"></div></div>`;
    const input = app.querySelector('#fullSearch'), info = app.querySelector('#searchInfo'), box = app.querySelector('#searchResults');
    let timer, lessons;
    const show = () => {
      const v = input.value.trim();
      history.replaceState(null, '', v ? `#/search?q=${encodeURIComponent(v)}` : '#/search');
      if (terms(v).length === 0) { box.innerHTML = ''; return; }
      const t0 = performance.now(), res = run(lessons, v), ts = terms(v);
      info.textContent = res.length ? `${res.length === 60 ? '60+' : res.length} lessons (${Math.round(performance.now() - t0)} ms)` : 'No lesson has all of these words in one section.';
      box.innerHTML = res.map(({ l, best, sections }) => `<a class="box sresult" href="#/${l.c}/${l.l}?s=${encodeURIComponent(best.h)}&q=${encodeURIComponent(v)}">
          <div class="sr-path">${escS(titles[l.c] || l.c)} &middot; ${escS(l.ch)}</div>
          <div class="sr-title">${escS(l.t)}${best.h !== l.t ? ` <span>&rsaquo; ${escS(best.h)}</span>` : ''}</div>
          <p>${snippet(best.t, ts)}</p>${sections > 1 ? `<div class="sr-more">${sections} sections match</div>` : ''}</a>`).join('');
    };
    input.focus();
    info.textContent = 'Loading the search index...';
    try { lessons = await loadIndex(); } catch (e) { info.textContent = `Could not load the search index (${e.message}).`; return; }
    info.textContent = 'Every word must appear in the same section. Put a phrase in quotes to match it exactly. Press / anywhere to search.';
    input.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(show, 150); });
    if (q) show();
  }

  // After opening a lesson from search: scroll to the section and mark the words.
  function reveal(params) {
    const body = document.getElementById('lessonBody');
    if (!body) return;
    const heading = params.get('s'), ts = terms(params.get('q') || '');
    const target = heading && [...body.querySelectorAll('h1,h2,h3,h4')].find(h => h.textContent.replace(/\s+/g, ' ').trim() === heading);
    if (target) { target.scrollIntoView({ block: 'start' }); target.classList.add('flash'); setTimeout(() => target.classList.remove('flash'), 2200); }
    if (!ts.length || !window.CSS?.highlights || typeof Highlight === 'undefined') return;
    const ranges = [], walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const n = walker.currentNode, low = n.data.toLowerCase();
      for (const t of ts) { let i = 0; while ((i = low.indexOf(t, i)) >= 0 && ranges.length < 500) { const r = new Range(); r.setStart(n, i); r.setEnd(n, i + t.length); ranges.push(r); i += t.length; } }
    }
    CSS.highlights.set('search', new Highlight(...ranges));
  }
  const clearReveal = () => window.CSS?.highlights?.delete('search');

  // ---------- revision sheet ----------
  async function revisePage(app, courses, slug, api) {
    const course = courses.find(c => c.slug === slug) || null;
    const r = await api('/api/highlights').catch(() => null);
    const all = r?.ok ? await r.json() : null;
    const counts = {};
    (all || []).forEach(h => (counts[h.course] = (counts[h.course] || 0) + 1));
    const picker = `<select id="reviseCourse" aria-label="Course">${course ? '' : '<option value="">Pick a course</option>'}${courses.map(c =>
      `<option value="${c.slug}" ${c.slug === slug ? 'selected' : ''}>${escS(c.title)}${counts[c.slug] ? ` (${counts[c.slug]})` : ''}</option>`).join('')}</select>`;
    let body = '';
    if (all === null) body = '<p>Could not reach the server.</p>';
    else if (!course) body = '<p class="exp">Pick a course to see its highlights and notes on one page.</p>';
    else {
      const full = await getJSON(`courses/${slug}/course.json`);
      const mine = all.filter(h => h.course === slug);
      if (!mine.length) body = `<p class="exp">No highlights in ${escS(course.title)} yet. Select text in a lesson and pick a colour or "Note".</p>`;
      else {
        const notes = mine.filter(h => h.note).length;
        body = `<p class="exp revise-stats">${mine.length} highlight${mine.length > 1 ? 's' : ''}, ${notes} with notes, from ${new Set(mine.map(h => h.lesson)).size} lessons</p>` +
          full.chapters.map(ch => {
            const lessons = ch.lessons.map(l => ({ l, hs: mine.filter(h => h.lesson === l.slug).sort((a, b) => a.createdAt.localeCompare(b.createdAt)) })).filter(x => x.hs.length);
            if (!lessons.length) return '';
            return `<section class="rv-chapter"><h2>${pad(ch.number)}. ${escS(ch.title)}</h2>${lessons.map(({ l, hs }) => `<div class="rv-lesson">
              <h3><a href="#/${slug}/${l.slug}">${escS(l.title)}</a></h3>
              ${hs.map(h => `<div class="rv-item rv-${h.color}"><blockquote>${escS(h.text)}</blockquote>${h.note ? `<p class="rv-note">${escS(h.note)}</p>` : ''}</div>`).join('')}</div>`).join('')}</section>`;
          }).join('');
      }
    }
    app.innerHTML = `<div class="home revise"><div class="rv-head"><div><h1>Revision sheet</h1>${course ? `<p class="rv-sub">${escS(course.title)}</p>` : ''}</div>
      <div class="rv-tools noprint">${picker}${course ? '<button class="btn" id="rvPrint" type="button">Print / Save as PDF</button>' : ''}</div></div>${body}</div>`;
    app.querySelector('#reviseCourse').onchange = e => { location.hash = `#/revise/${e.target.value}`; };
    app.querySelector('#rvPrint')?.addEventListener('click', () => window.print());
  }

  return { searchPage, reveal, clearReveal, revisePage };
})();
