// Drawing board: one per lesson, saved on the server until the reader deletes it.
// Items are plain objects drawn as SVG; text always goes through textContent.
const Board = (() => {
  const NS = 'http://www.w3.org/2000/svg';
  const COLORS = ['#e7e7e7', '#facc15', '#22c55e', '#38bdf8', '#f472b6', '#f87171'];
  const TOOLS = [['move', 'Select and move', '↖'], ['pen', 'Pen', '✎'], ['line', 'Line', '╱'], ['arrow', 'Arrow', '→'], ['rect', 'Box', '▭'],
    ['ellipse', 'Ellipse', '◯'], ['text', 'Text', 'T'], ['note', 'Sticky note', '▤'], ['erase', 'Eraser', '⌫']];
  const BOXY = ['rect', 'ellipse', 'note', 'diagram']; // have a size that can be dragged
  const url = (s) => `/api/board?course=${s.course}&lesson=${s.lesson}`;
  const call = (u, opts = {}) => fetch(u, { ...opts, headers: { 'Content-Type': 'application/json', 'X-User-Id': 'web' } }).catch(() => null);

  let S = null;       // board of the current lesson: { course, lesson, items, v, undo, redo, loaded, dirty, saving }
  let tool = 'pen', color = COLORS[0], selected = null, noteTimer;

  const fab = document.createElement('button');
  fab.type = 'button'; fab.className = 'hl-ui boardfab'; fab.textContent = 'Board'; fab.hidden = true;
  const panel = document.createElement('aside');
  panel.className = 'hl-ui board'; panel.hidden = true; panel.setAttribute('aria-label', 'Drawing board');
  panel.innerHTML = `<header><b>Board</b><span class="bd-status" role="status"></span>
      <button type="button" data-do="full" title="Full screen / side">⤢</button><button type="button" data-do="clear" title="Delete this board">🗑</button><button type="button" data-do="close" title="Close">×</button></header>
    <div class="bd-tools" role="toolbar" aria-label="Drawing tools">${TOOLS.map(([id, name, icon]) => `<button type="button" data-tool="${id}" title="${name}" aria-label="${name}">${icon}</button>`).join('')}
      <span class="bd-sep"></span>${COLORS.map(c => `<button type="button" class="bd-color" data-color="${c}" style="background:${c}" aria-label="Colour ${c}"></button>`).join('')}
      <span class="bd-sep"></span><button type="button" data-do="undo" title="Undo (Ctrl+Z)">↶</button><button type="button" data-do="redo" title="Redo">↷</button></div>
    <div class="bd-scroll"><svg class="bd-svg" tabindex="0" aria-label="Drawing area"></svg></div>
    <form class="bd-ai"><input type="text" maxlength="1000" placeholder="AI, draw... (empty = the selected note)" aria-label="What should the AI draw"><button class="btn">AI draw</button></form>`;
  document.body.append(fab, panel);
  const svg = panel.querySelector('svg'), scroll = panel.querySelector('.bd-scroll'), status = panel.querySelector('.bd-status');
  const aiForm = panel.querySelector('form'), aiInput = aiForm.querySelector('input');
  const say = (t) => { status.textContent = t; };

  // ---------- drawing ----------
  const el = (name, attrs, parent) => { const e = document.createElementNS(NS, name); for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v); parent?.append(e); return e; };
  const box = (it) => ({ x: Math.min(it.x, it.x + it.w), y: Math.min(it.y, it.y + it.h), w: Math.abs(it.w), h: Math.abs(it.h) });

  function textBlock(g, it, x, y, width, fill, anchor) {
    const t = el('text', { fill, 'font-size': 15, 'text-anchor': anchor }, g);
    const perLine = Math.max(8, Math.floor(width / 8));
    const lines = String(it.text || '').split('\n').flatMap(line => line.match(new RegExp(`.{1,${perLine}}(\\s|$)|.{1,${perLine}}`, 'g')) ?? ['']);
    lines.forEach((line, i) => { el('tspan', { x, y: y + i * 19 }, t).textContent = line; });
    return lines.length * 19;
  }

  const rendered = new Map(); // mermaid source -> svg markup
  let drawNo = 0;
  async function mermaidSvg(src) {
    if (!rendered.has(src)) {
      try { rendered.set(src, (await mermaid.render(`boarddiagram${drawNo++}`, src)).svg); }
      catch { document.querySelectorAll('body > [id*="boarddiagram"]').forEach(x => x.remove()); rendered.set(src, null); }
    }
    return rendered.get(src);
  }

  function drawItem(it, i) {
    const g = el('g', { 'data-i': i, class: 'bd-item' }, svg);
    const line = { stroke: it.color, 'stroke-width': 2.5, fill: 'none', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' };
    const b = box(it);
    if (it.type === 'pen') {
      const d = it.pts.reduce((a, v, k) => a + (k % 2 ? ` ${v}` : `${k ? ' L' : 'M'}${v}`), '');
      el('path', { d: it.pts.length === 2 ? `${d} l0.1 0` : d, ...line }, g);
      el('path', { d, stroke: 'transparent', 'stroke-width': 14, fill: 'none' }, g);
    } else if (it.type === 'line' || it.type === 'arrow') {
      const x2 = it.x + it.w, y2 = it.y + it.h;
      el('line', { x1: it.x, y1: it.y, x2, y2, ...line }, g);
      if (it.type === 'arrow') {
        const a = Math.atan2(it.h, it.w), p = (da) => `${x2 - 13 * Math.cos(a + da)},${y2 - 13 * Math.sin(a + da)}`;
        el('polyline', { points: `${p(0.45)} ${x2},${y2} ${p(-0.45)}`, ...line }, g);
      }
      el('line', { x1: it.x, y1: it.y, x2, y2, stroke: 'transparent', 'stroke-width': 14 }, g);
    } else if (it.type === 'rect' || it.type === 'ellipse') {
      const fill = { fill: 'transparent' };
      if (it.type === 'rect') el('rect', { x: b.x, y: b.y, width: b.w, height: b.h, rx: 8, ...line, ...fill }, g);
      else el('ellipse', { cx: b.x + b.w / 2, cy: b.y + b.h / 2, rx: b.w / 2, ry: b.h / 2, ...line, ...fill }, g);
      if (it.text) { const n = String(it.text).split('\n').length; textBlock(g, it, b.x + b.w / 2, b.y + b.h / 2 - (n - 1) * 9 + 5, b.w - 8, '#e7e7e7', 'middle'); }
    } else if (it.type === 'text') {
      textBlock(g, it, it.x, it.y, 520, it.color, 'start');
    } else if (it.type === 'note') {
      const bg = el('rect', { x: b.x, y: b.y, width: b.w, height: b.h, rx: 8, fill: '#1d1a0b', stroke: it.color, 'stroke-width': 1.5 }, g);
      const used = textBlock(g, it, b.x + 12, b.y + 24, b.w - 24, '#f5f5f4', 'start');
      bg.setAttribute('height', Math.max(b.h, used + 20));
    } else if (it.type === 'diagram') {
      el('rect', { x: b.x, y: b.y, width: b.w, height: b.h, rx: 8, fill: '#0b0b0b', stroke: '#333' }, g);
      mermaidSvg(it.src).then(markup => {
        if (!g.isConnected) return;
        if (!markup) { el('text', { x: b.x + 12, y: b.y + 24, fill: '#f87171', 'font-size': 14 }, g).textContent = 'This diagram could not be drawn.'; return; }
        const holder = el('g', { class: 'bd-diagram' }, g); holder.innerHTML = markup;
        const inner = holder.querySelector('svg');
        if (!inner) return;
        for (const [k, v] of Object.entries({ x: b.x + 8, y: b.y + 8, width: b.w - 16, height: b.h - 16 })) inner.setAttribute(k, v);
        inner.style.maxWidth = 'none';
      });
    }
    return g;
  }

  function render() {
    svg.replaceChildren();
    const items = S?.items ?? [];
    let maxX = 0, maxY = 0;
    items.forEach((it, i) => {
      drawItem(it, i);
      const xs = it.type === 'pen' ? it.pts.filter((_, k) => !(k % 2)) : [it.x, it.x + it.w], ys = it.type === 'pen' ? it.pts.filter((_, k) => k % 2) : [it.y, it.y + it.h];
      maxX = Math.max(maxX, ...xs); maxY = Math.max(maxY, ...ys);
    });
    // the canvas grows with the drawing; scroll to reach it
    svg.style.width = `${Math.max(scroll.clientWidth, maxX + 300)}px`;
    svg.style.height = `${Math.max(scroll.clientHeight, maxY + 300)}px`;
    const it = items[selected];
    if (it && tool === 'move') {
      const r = svg.querySelector(`[data-i="${selected}"]`).getBBox();
      el('rect', { x: r.x - 4, y: r.y - 4, width: r.width + 8, height: r.height + 8, class: 'bd-sel' }, svg);
      if (BOXY.includes(it.type)) el('rect', { x: r.x + r.width - 4, y: r.y + r.height - 4, width: 14, height: 14, class: 'bd-handle' }, svg);
      const x = r.x + r.width + 4, y = Math.max(11, r.y - 4);
      const del = el('g', { class: 'bd-del', role: 'button', 'aria-label': 'Delete selected' }, svg);
      el('title', {}, del).textContent = 'Delete only this';
      el('circle', { cx: x, cy: y, r: 11 }, del);
      el('path', { d: `M${x - 4} ${y - 4}l8 8M${x + 4} ${y - 4}l-8 8` }, del);
    }
    panel.querySelectorAll('[data-tool]').forEach(b => b.setAttribute('aria-pressed', b.dataset.tool === tool));
    panel.querySelectorAll('[data-color]').forEach(b => b.setAttribute('aria-pressed', b.dataset.color === color));
  }

  // ---------- saving ----------
  let timer;
  function remember() { S.undo.push(JSON.stringify(S.items)); if (S.undo.length > 60) S.undo.shift(); S.redo = []; }
  function changed() { S.dirty = true; say('Saving...'); clearTimeout(timer); const s = S; timer = setTimeout(() => save(s), 700); render(); }
  async function save(s) {
    if (!s?.loaded || !s.dirty || s.saving) return;
    s.saving = true; s.dirty = false;
    const r = await call(url(s), { method: 'PUT', body: JSON.stringify({ items: s.items, v: s.v }) });
    s.saving = false;
    if (r?.ok) { s.v = (await r.json()).v; if (s === S) say(s.dirty ? 'Saving...' : 'Saved'); if (s.dirty) save(s); return; }
    s.dirty = true;
    if (r?.status === 409) {
      const theirs = await call(url(s));
      if (!theirs?.ok) return say('Not saved');
      const t = await theirs.json();
      s.v = t.v;
      if (!confirm('This board was changed on another device or tab. OK keeps what you see here (replaces the other). Cancel loads the other one.')) { s.items = t.items; s.dirty = false; if (s === S) { selected = null; render(); say('Loaded'); } return; }
      return save(s);
    }
    if (s === S) say(r?.status === 400 ? 'Not saved: board too large' : 'Not saved. Check the connection, then draw again.');
  }
  addEventListener('beforeunload', e => { if (S?.dirty || S?.saving) e.preventDefault(); });

  async function load() {
    const s = S;
    if (!s || s.loaded) return render();
    say('Loading...');
    s.loading ??= call(url(s)).then(async r => {
      if (!r?.ok) { s.loading = null; return; } // never save over a board that was not read
      const d = await r.json();
      Object.assign(s, { items: d.items, v: d.v, loaded: true });
    });
    await s.loading;
    if (s !== S) return;
    say(s.loaded ? '' : 'Could not load the board. Close and open it again.');
    render();
  }

  // ---------- pointer ----------
  let drag = null, last = { i: null, at: 0 };
  const point = (e) => { const r = svg.getBoundingClientRect(); return [Math.round(e.clientX - r.left), Math.round(e.clientY - r.top)]; };
  const hit = (e) => { const g = document.elementFromPoint(e.clientX, e.clientY)?.closest('.bd-item'); return g && svg.contains(g) ? Number(g.dataset.i) : null; };

  function editText(i, fresh) {
    const it = S.items[i], s = S;
    const ta = document.createElement('textarea');
    ta.className = 'bd-edit'; ta.value = it.text || ''; ta.maxLength = 2000; ta.setAttribute('aria-label', 'Text');
    const b = box(it);
    ta.style.left = `${b.x}px`; ta.style.top = `${it.type === 'text' ? b.y - 18 : b.y}px`;
    ta.style.width = `${Math.max(180, b.w)}px`; ta.style.height = `${Math.max(60, b.h)}px`;
    scroll.append(ta); ta.focus();
    let done = false;
    const finish = (keep) => {
      if (done) return; done = true; ta.remove();
      const v = ta.value.trim();
      if (keep && v !== (it.text || '')) { if (!fresh) remember(); it.text = v; }
      if (['text', 'note'].includes(it.type) && !it.text) { const k = s.items.indexOf(it); if (k >= 0) s.items.splice(k, 1); }
      if (s === S) changed(); else { s.dirty = true; save(s); }
    };
    ta.addEventListener('blur', () => finish(true));
    ta.addEventListener('keydown', e => { e.stopPropagation(); if (e.key === 'Escape') finish(false); if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) finish(true); });
  }

  svg.addEventListener('pointerdown', e => {
    if (!S?.loaded || e.button > 0) return;
    e.preventDefault(); svg.focus({ preventScroll: true });
    const [x, y] = point(e);
    if (tool === 'move') {
      if (e.target.closest('.bd-del')) return removeSelected();
      if (e.target.classList.contains('bd-handle')) { remember(); drag = { mode: 'size', x, y, from: { ...S.items[selected] } }; }
      else {
        selected = hit(e);
        // two presses on one item edit its text (no dblclick event: each press redraws the item)
        if (selected !== null && selected === last.i && e.timeStamp - last.at < 450 && ['rect', 'ellipse', 'text', 'note'].includes(S.items[selected].type)) {
          last = { i: null, at: 0 };
          return setTimeout(() => editText(selected));
        }
        last = { i: selected, at: e.timeStamp };
        if (selected !== null) drag = { mode: 'move', x, y, from: structuredClone(S.items[selected]), moved: false };
        render();
      }
    } else if (tool === 'erase') { drag = { mode: 'erase', first: true }; erase(e); }
    else if (tool === 'text' || tool === 'note') {
      e.stopPropagation(); remember();
      S.items.push({ type: tool, color: tool === 'note' && color === COLORS[0] ? COLORS[1] : color, x, y, w: tool === 'note' ? 240 : 0, h: tool === 'note' ? 80 : 0, text: '' });
      render(); setTimeout(() => editText(S.items.length - 1, true));
      return;
    } else {
      remember();
      S.items.push(tool === 'pen' ? { type: 'pen', color, x: 0, y: 0, w: 0, h: 0, pts: [x, y] } : { type: tool, color, x, y, w: 0, h: 0 });
      drag = { mode: 'draw', x, y }; render();
    }
    if (drag) svg.setPointerCapture(e.pointerId);
  });

  function erase(e) {
    const i = hit(e);
    if (i === null) return;
    if (drag.first) { remember(); drag.first = false; }
    S.items.splice(i, 1); selected = null; changed();
  }

  svg.addEventListener('pointermove', e => {
    if (!drag || !S) return;
    const [x, y] = point(e);
    if (drag.mode === 'erase') return erase(e);
    if (drag.mode === 'draw') {
      const it = S.items.at(-1);
      if (it.type === 'pen') { if (it.pts.length < 4000 && Math.hypot(x - it.pts.at(-2), y - it.pts.at(-1)) > 2) it.pts.push(x, y); }
      else { it.w = x - drag.x; it.h = y - drag.y; }
    } else if (drag.mode === 'move') {
      const dx = x - drag.x, dy = y - drag.y, f = drag.from, it = S.items[selected];
      if (!drag.moved) { if (Math.hypot(dx, dy) < 3) return; remember(); drag.moved = true; }
      if (it.type === 'pen') it.pts = f.pts.map((v, k) => v + (k % 2 ? dy : dx)); else { it.x = f.x + dx; it.y = f.y + dy; }
    } else {
      const it = S.items[selected], f = drag.from;
      it.w = Math.max(60, Math.abs(f.w) + x - drag.x); it.h = Math.max(40, Math.abs(f.h) + y - drag.y);
      Object.assign(it, { x: Math.min(f.x, f.x + f.w), y: Math.min(f.y, f.y + f.h) });
    }
    render();
  });

  function endDrag() {
    if (!drag || !S) { drag = null; return; }
    const d = drag; drag = null;
    if (d.mode === 'draw') {
      const it = S.items.at(-1);
      if (it.type !== 'pen' && Math.hypot(it.w, it.h) < 6) { S.items.pop(); S.undo.pop(); return render(); } // a click, not a shape
      changed();
    } else if (d.mode === 'size' || d.moved) changed();
  }
  svg.addEventListener('pointerup', endDrag);
  svg.addEventListener('pointercancel', endDrag);

  // ---------- commands ----------
  function removeSelected() { // one item only; Undo brings it back
    if (!S?.items[selected]) return;
    remember(); S.items.splice(selected, 1); selected = null; changed();
  }
  function step(from, to) {
    if (!S?.loaded || !from.length) return;
    to.push(JSON.stringify(S.items)); S.items = JSON.parse(from.pop()); selected = null; changed();
  }
  panel.addEventListener('keydown', e => {
    if (e.target.closest('input,textarea') || !S?.loaded) return;
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') { e.preventDefault(); e.shiftKey ? step(S.redo, S.undo) : step(S.undo, S.redo); }
    else if ((e.key === 'Delete' || e.key === 'Backspace') && selected !== null) { e.preventDefault(); removeSelected(); }
    e.stopPropagation(); // site shortcuts (F, /) stay off while drawing
  });
  panel.addEventListener('click', async e => {
    const b = e.target.closest('header button, .bd-tools button'); if (!b) return;
    if (b.dataset.tool) { tool = b.dataset.tool; selected = null; svg.dataset.tool = tool; render(); }
    else if (b.dataset.color) {
      color = b.dataset.color;
      if (tool === 'move' && S?.items[selected]) { remember(); S.items[selected].color = color; changed(); } else render();
    } else if (b.dataset.do === 'close') show(false);
    else if (b.dataset.do === 'full') { panel.classList.toggle('full'); render(); }
    else if (b.dataset.do === 'undo') step(S?.undo ?? [], S?.redo);
    else if (b.dataset.do === 'redo') step(S?.redo ?? [], S?.undo);
    else if (b.dataset.do === 'clear') {
      const s = S;
      if (!s?.loaded || !confirm('Delete this whole board? This cannot be undone.')) return;
      clearTimeout(timer);
      const r = await call(url(s), { method: 'DELETE' });
      if (!r?.ok) return say('Could not delete.');
      Object.assign(s, { items: [], v: 0, undo: [], redo: [], dirty: false });
      selected = null; render(); say('Deleted');
    }
  });

  // first free place below everything already drawn
  const bottom = () => S.items.reduce((m, it) => Math.max(m, it.type === 'pen' ? Math.max(...it.pts.filter((_, k) => k % 2)) : Math.max(it.y, it.y + it.h) + (it.type === 'note' ? 40 : 0)), 0);

  aiForm.addEventListener('submit', async e => {
    e.preventDefault();
    const s = S, picked = s?.items[selected];
    const prompt = aiInput.value.trim() || picked?.text;
    if (!s?.loaded) return;
    if (!prompt) return say('Type what to draw, or select a note.');
    const btn = aiForm.querySelector('button');
    btn.disabled = true; say('AI is drawing, then two reviewers check it...');
    const r = await call('/api/diagram', { method: 'POST', body: JSON.stringify({ course: s.course, lesson: s.lesson, prompt }) });
    const d = await r?.json().catch(() => null);
    btn.disabled = false;
    if (!r?.ok) return s === S && say(d?.error || 'Could not reach the AI.');
    const markup = await mermaidSvg(d.mermaid);
    if (!markup) return s === S && say('The AI diagram did not draw. Try again.');
    const [, , vw = 600, vh = 400] = markup.match(/viewBox="([^"]+)"/)?.[1].split(/\s+/).map(Number) ?? [];
    const w = Math.round(Math.min(Math.max(vw, 280), Math.max(320, scroll.clientWidth - 60))), h = Math.round(Math.max(120, (w - 16) * vh / vw + 16));
    s.undo.push(JSON.stringify(s.items));
    const y = s.items.length && s === S ? bottom() + 30 : 30;
    s.items.push({ type: 'diagram', color: '#e7e7e7', x: 30, y, w, h, src: d.mermaid });
    aiInput.value = '';
    if (s === S) { tool = 'move'; svg.dataset.tool = tool; selected = s.items.length - 1; } // ready to move or delete
    if (s === S) { changed(); scroll.scrollTop = Math.max(0, y - 20); } else { s.dirty = true; save(s); }
    const note = d.problems?.length ? `Reviewers still see: ${d.problems.join(' | ')}` : d.checkers ? `Checked by ${d.checkers} AI reviewer${d.checkers > 1 ? 's' : ''}` : 'Drawn without review';
    if (s === S) { clearTimeout(noteTimer); noteTimer = setTimeout(() => { say(note); status.title = note; }, 1500); } // after "Saved"
  });

  // ---------- open, close, lesson changes ----------
  function show(on) {
    panel.hidden = !on;
    fab.hidden = on || !S;
    if (on) return load();
    save(S);
  }
  fab.onclick = () => show(true);

  function lesson(course, slug) {
    if (S && S.course === course && S.lesson === slug) return;
    if (S) { clearTimeout(timer); save(S); }
    panel.hidden = true; panel.querySelector('.bd-edit')?.remove();
    selected = null; say('');
    S = course ? { course, lesson: slug, items: [], v: 0, undo: [], redo: [], loaded: false, dirty: false } : null;
    fab.hidden = !S;
  }

  async function addNote(text) {
    if (!S) return;
    await show(true);
    if (!S.loaded) return;
    remember();
    S.items.push({ type: 'note', color: COLORS[1], x: 30, y: S.items.length ? bottom() + 30 : 30, w: 320, h: 70, text: text.slice(0, 2000) });
    tool = 'move'; svg.dataset.tool = tool; selected = S.items.length - 1;
    changed();
    scroll.scrollTop = Math.max(0, S.items[selected].y - 20);
  }

  svg.dataset.tool = tool;
  return { lesson, addNote };
})();
window.Board = Board;
