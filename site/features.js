// AI tutor chat + highlights. Loaded after app.js; app.js calls Features.onLesson(course, lesson).
const Features = (() => {
  const uid = localStorage.getItem('uid') || (() => { const v = crypto.randomUUID(); localStorage.setItem('uid', v); return v; })();
  const api = (url, opts = {}) => fetch(url, { ...opts, headers: { 'Content-Type': 'application/json', 'X-User-Id': uid, ...(opts.headers || {}) } });
  const escH = (s) => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  let ctx = null; // { course, lesson, title }
  const chats = {}; // per-lesson chat history
  const keyOf = (c) => `${c.course}/${c.lesson}`;
  const loads = {}; // per-lesson fetch of the saved chat
  const chatUrl = (c) => `/api/chat?course=${c.course}&lesson=${c.lesson}`;
  const chatOf = (c) => (chats[keyOf(c)] ??= []);
  function loadChat(c) {
    const key = keyOf(c);
    return loads[key] ??= api(chatUrl(c)).then(r => (r.ok ? r.json() : Promise.reject()))
      .then(saved => { chats[key] = saved; })
      .catch(() => { delete loads[key]; }); // server down: try again next time
  }

  // ---------- text-offset helpers over the lesson body ----------
  function textNodes(root) {
    const out = [];
    const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode: n => (n.parentElement.closest('svg,.mermaid,.hl-ui') ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
    });
    let pos = 0;
    while (w.nextNode()) { const n = w.currentNode; out.push({ n, start: pos, end: pos + n.data.length }); pos += n.data.length; }
    return out;
  }
  const fullText = (nodes) => nodes.map(x => x.n.data).join('');
  function offsetOf(nodes, node, off) {
    const x = nodes.find(t => t.n === node);
    return x ? x.start + off : -1;
  }
  function wrap(nodes, start, end, h) {
    for (const t of nodes) {
      if (t.end <= start || t.start >= end) continue;
      let n = t.n;
      const a = Math.max(0, start - t.start), b = Math.min(n.data.length, end - t.start);
      if (b <= a || !n.data.slice(a, b).trim()) continue;
      // inline code fully inside the range: mark the whole code box, so the highlight has no gaps
      const code = n.parentElement;
      const whole = a === 0 && b === n.data.length && code.tagName === 'CODE' && code.parentElement.tagName !== 'PRE' && code.childNodes.length === 1;
      if (!whole) {
        if (b < n.data.length) n.splitText(b);
        if (a > 0) n = n.splitText(a);
      }
      const target = whole ? code : n;
      const m = document.createElement('mark');
      paint(m, h);
      target.parentNode.insertBefore(m, target); m.append(target);
    }
  }
  function paint(m, h) {
    m.className = `hl hl-${h.color}${h.note ? ' noted' : ''}`;
    m.dataset.id = h.id; m.dataset.note = h.note || '';
    m.title = h.note || 'Click to add a note';
  }
  function locate(full, h) {
    const withCtx = full.indexOf(h.prefix + h.text + h.suffix);
    if (withCtx >= 0) return withCtx + h.prefix.length;
    return full.indexOf(h.text);
  }
  function applyAll(body, list) {
    for (const h of list) {
      const nodes = textNodes(body);
      const s = locate(fullText(nodes), h);
      if (s >= 0) wrap(nodes, s, s + h.text.length, h);
    }
  }

  const COLORS = ['yellow', 'green', 'blue', 'pink', 'orange', 'purple', 'teal', 'red'];

  // ---------- selection toolbar ----------
  const bar = document.createElement('div');
  bar.className = 'hl-ui selbar'; bar.hidden = true;
  bar.innerHTML = `${COLORS.map(c => `<button class="dot hl-${c}" data-c="${c}" title="Highlight"></button>`).join('')}
    <button data-act="note">Note</button><button data-act="board">Board</button><button data-act="ask">Ask AI</button><button data-act="copy">Copy</button>`;
  document.body.append(bar);
  let pending = null; // { start, end, text }

  function onSelect() {
    const body = document.getElementById('lessonBody');
    const sel = getSelection();
    if (!body || !sel.rangeCount || sel.isCollapsed) { bar.hidden = true; return; }
    const r = sel.getRangeAt(0);
    if (!body.contains(r.commonAncestorContainer)) { bar.hidden = true; return; }
    const nodes = textNodes(body);
    const s = offsetOf(nodes, r.startContainer, r.startOffset), e = offsetOf(nodes, r.endContainer, r.endOffset);
    const text = sel.toString().trim();
    if (s < 0 || e <= s || !text) { bar.hidden = true; return; }
    const full = fullText(nodes);
    // Trim the stored range to the trimmed text so it re-locates exactly.
    const raw = full.slice(s, e), lead = raw.length - raw.trimStart().length, trail = raw.length - raw.trimEnd().length;
    pending = { start: s + lead, end: e - trail, text: full.slice(s + lead, e - trail) };
    const rect = r.getBoundingClientRect();
    bar.style.top = `${rect.top + scrollY - 44}px`;
    bar.hidden = false; // measured only once visible
    const w = bar.offsetWidth;
    bar.style.left = `${Math.max(8, Math.min(rect.left + rect.width / 2 - w / 2, innerWidth - w - 8)) + scrollX}px`;
  }
  document.addEventListener('mouseup', () => setTimeout(onSelect, 0));
  document.addEventListener('keyup', e => { if (e.shiftKey) onSelect(); });

  bar.addEventListener('mousedown', e => e.preventDefault()); // keep the selection alive
  bar.addEventListener('click', async e => {
    const b = e.target.closest('button'); if (!b || !pending || !ctx) return;
    const p = pending;
    if (b.dataset.act === 'copy') { await navigator.clipboard.writeText(p.text); }
    else if (b.dataset.act === 'ask') { openChat(p.text); }
    else if (b.dataset.act === 'board') { Board.addNote(p.text); }
    else if (b.dataset.c || b.dataset.act === 'note') {
      const body = document.getElementById('lessonBody');
      const full = fullText(textNodes(body));
      const payload = { course: ctx.course, lesson: ctx.lesson, lessonTitle: ctx.title, text: p.text, color: b.dataset.c || 'yellow',
        prefix: full.slice(Math.max(0, p.start - 40), p.start), suffix: full.slice(p.end, p.end + 40) };
      const r = await api('/api/highlights', { method: 'POST', body: JSON.stringify(payload) }).catch(() => null);
      if (!r?.ok) { toast('Could not save highlight. Is the server running (npm start)?'); }
      else {
        const h = await r.json();
        wrap(textNodes(body), p.start, p.end, h);
        if (b.dataset.act === 'note') openNote(h.id, marksOf(h.id)[0]); else toast('Highlight saved');
      }
    }
    getSelection().removeAllRanges(); bar.hidden = true; pending = null;
  });

  // ---------- note editor: opens on a highlight ----------
  const pop = document.createElement('div');
  pop.className = 'hl-ui notepop'; pop.hidden = true;
  pop.setAttribute('role', 'dialog'); pop.setAttribute('aria-label', 'Highlight note');
  pop.innerHTML = `<div class="np-head"><div class="np-colors" role="group" aria-label="Highlight colour">${COLORS.map(c => `<button type="button" class="dot hl-${c}" data-c="${c}" aria-label="${c}"></button>`).join('')}</div>
    <button type="button" class="np-x" aria-label="Close">&times;</button></div>
    <blockquote class="np-quote"></blockquote>
    <textarea rows="4" maxlength="2000" aria-label="Note" placeholder="Why this matters, an example, an interview angle..."></textarea>
    <div class="np-actions"><button type="button" class="np-del">Delete highlight</button><span class="np-hint">Ctrl+Enter saves</span>
      <button type="button" class="btn ghost np-cancel">Cancel</button><button type="button" class="btn np-save">Save</button></div>`;
  document.body.append(pop);
  const note = pop.querySelector('textarea');
  let editing = null; // { id, color }
  const marksOf = (id) => [...document.querySelectorAll(`mark.hl[data-id="${CSS.escape(id)}"]`)];
  function openNote(id, anchor) {
    const ms = marksOf(id); if (!ms.length || !anchor) return;
    editing = { id, color: COLORS.find(c => ms[0].classList.contains(`hl-${c}`)) || 'yellow' };
    const text = ms.map(m => m.textContent).join(' ').replace(/\s+/g, ' ').trim();
    pop.querySelector('.np-quote').textContent = text.length > 220 ? text.slice(0, 220) + '…' : text;
    note.value = ms[0].dataset.note || '';
    pop.dataset.color = editing.color;
    pop.querySelectorAll('[data-c]').forEach(x => x.classList.toggle('on', x.dataset.c === editing.color));
    pop.hidden = false; bar.hidden = true;
    const r = anchor.getBoundingClientRect(), w = pop.offsetWidth, h = pop.offsetHeight;
    const below = r.bottom + 10 + h < innerHeight;
    pop.style.top = `${(below ? r.bottom + 10 : Math.max(10, r.top - h - 10)) + scrollY}px`;
    pop.style.left = `${Math.min(Math.max(10, r.left + r.width / 2 - w / 2), innerWidth - w - 10) + scrollX}px`;
    note.focus();
  }
  function closeNote() { pop.hidden = true; editing = null; }
  async function patch(body) {
    const r = await api(`/api/highlights/${editing.id}`, { method: 'PATCH', body: JSON.stringify(body) }).catch(() => null);
    if (!r?.ok) toast('Could not save. Is the server running?');
    return !!r?.ok;
  }
  pop.addEventListener('click', async e => {
    const b = e.target.closest('button'); if (!b || !editing) return;
    const { id } = editing;
    if (b.dataset.c) {
      if (!(await patch({ color: b.dataset.c }))) return;
      editing.color = pop.dataset.color = b.dataset.c;
      marksOf(id).forEach(m => { COLORS.forEach(c => m.classList.remove(`hl-${c}`)); m.classList.add(`hl-${b.dataset.c}`); });
      pop.querySelectorAll('[data-c]').forEach(x => x.classList.toggle('on', x === b));
    } else if (b.classList.contains('np-save')) {
      const v = note.value.trim();
      if (!(await patch({ note: v }))) return;
      marksOf(id).forEach(m => { m.dataset.note = v; m.title = v || 'Click to add a note'; m.classList.toggle('noted', !!v); });
      closeNote(); toast(v ? 'Note saved' : 'Note removed');
    } else if (b.classList.contains('np-del')) {
      const r = await api(`/api/highlights/${id}`, { method: 'DELETE' }).catch(() => null);
      if (!r?.ok) return toast('Could not delete. Is the server running?');
      marksOf(id).forEach(x => x.replaceWith(...x.childNodes));
      closeNote(); toast('Highlight removed');
    } else closeNote(); // Cancel or the close button
  });
  note.addEventListener('keydown', e => {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); pop.querySelector('.np-save').click(); }
    if (e.key === 'Escape') { e.stopPropagation(); closeNote(); }
  });
  document.addEventListener('mousedown', e => { if (!pop.hidden && !pop.contains(e.target) && !e.target.closest('mark.hl')) closeNote(); });
  document.addEventListener('click', e => {
    const m = e.target.closest('mark.hl'); if (!m || !getSelection().isCollapsed) return;
    openNote(m.dataset.id, m);
  });

  function toast(msg) {
    const t = document.createElement('div'); t.className = 'hl-ui toast'; t.textContent = msg;
    document.body.append(t); setTimeout(() => t.remove(), 2200);
  }

  // ---------- chat panel ----------
  const fab = document.createElement('button');
  fab.className = 'hl-ui fab'; fab.textContent = 'Ask AI'; fab.hidden = true;
  const panel = document.createElement('aside');
  panel.className = 'hl-ui chat'; panel.hidden = true;
  panel.innerHTML = `<div class="chat-resize" role="separator" aria-orientation="vertical" aria-label="Resize chat" tabindex="0" title="Drag to resize"></div><header><b>AI Tutor</b><span id="chatScope"></span><button id="chatReset" title="Reset to default size" aria-label="Reset chat to default size"><svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/></svg></button><button id="chatExpand" title="Full screen" aria-label="Full screen chat" aria-pressed="false"><svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7"/></svg></button><button id="chatDelete" title="Delete this chat" aria-label="Delete this chat"><svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6M10 11v6M14 11v6"/></svg></button><button id="chatClose" title="Close">&times;</button></header>
    <div id="chatLog"></div>
    <div id="chatQuote" hidden></div>
    <form id="chatForm"><textarea id="chatIn" rows="2" placeholder="Ask about this lesson..."></textarea><button class="btn">Send</button></form>`;
  document.body.append(fab, panel);
  const log = panel.querySelector('#chatLog'), input = panel.querySelector('#chatIn'), quote = panel.querySelector('#chatQuote');
  let selection = '';
  const busy = new Set(); // lessons with an answer still arriving

  fab.onclick = () => openChat();
  panel.querySelector('#chatDelete').onclick = async () => {
    const c = ctx;
    if (!c || busy.has(keyOf(c)) || !confirm('Delete the saved chat for this lesson?')) return;
    const r = await api(chatUrl(c), { method: 'DELETE' }).catch(() => null);
    if (!r?.ok) return toast('Could not delete the chat. Is the server running?');
    chats[keyOf(c)] = [];
    renderLog();
  };
  // the page makes room for the chat only while it is open
  function showPanel(open) { panel.hidden = !open; document.body.classList.toggle('chat-open', open); if (!open) expand(false); }
  // full-screen chat: the panel covers the page; the button or Esc brings it back to the side
  const expandBtn = panel.querySelector('#chatExpand');
  const grip = panel.querySelector('.chat-resize');
  const setWidth = (w, save) => {
    w = Math.round(Math.min(Math.max(w, 320), innerWidth * 0.85));
    document.documentElement.style.setProperty('--chat-w', `${w}px`);
    if (save) try { localStorage.setItem('chatW', w); } catch { /* storage blocked */ }
  };
  try { const w = Number(localStorage.getItem('chatW')); if (w) setWidth(w); } catch { /* storage blocked */ }
  grip.addEventListener('pointerdown', e => {
    e.preventDefault(); grip.setPointerCapture(e.pointerId); panel.classList.add('resizing');
    const move = ev => setWidth(innerWidth - ev.clientX - 16);
    const up = ev => { grip.removeEventListener('pointermove', move); grip.removeEventListener('pointerup', up); panel.classList.remove('resizing'); setWidth(innerWidth - ev.clientX - 16, true); };
    grip.addEventListener('pointermove', move); grip.addEventListener('pointerup', up);
  });
  // back to the default width, and out of full screen
  const resetSize = () => {
    document.documentElement.style.removeProperty('--chat-w');
    try { localStorage.removeItem('chatW'); } catch { /* storage blocked */ }
    expand(false);
  };
  panel.querySelector('#chatReset').onclick = resetSize;
  grip.addEventListener('dblclick', resetSize);
  grip.addEventListener('keydown', e => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    setWidth(panel.getBoundingClientRect().width + (e.key === 'ArrowLeft' ? 40 : -40), true);
  });
  const COLLAPSE = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 14h6v6M20 10h-6V4M14 10l7-7M3 21l7-7"/></svg>';
  function expand(on) {
    panel.classList.toggle('expanded', on);
    expandBtn.setAttribute('aria-pressed', on);
    expandBtn.title = on ? 'Exit full screen' : 'Full screen';
    expandBtn.innerHTML = on ? COLLAPSE : '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7"/></svg>';
  }
  expandBtn.onclick = () => { expand(!panel.classList.contains('expanded')); input.focus(); };
  panel.addEventListener('keydown', e => { if (e.key === 'Escape' && panel.classList.contains('expanded')) { e.stopPropagation(); expand(false); } });
  panel.querySelector('#chatClose').onclick = () => { showPanel(false); fab.hidden = !ctx; };
  input.addEventListener('keydown', e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); panel.querySelector('#chatForm').requestSubmit(); } });

  function openChat(sel = '') {
    if (!ctx) return;
    showPanel(true); fab.hidden = true;
    selection = sel;
    quote.hidden = !sel;
    quote.innerHTML = sel ? `<span>About the selected text:</span> “${escH(sel.length > 220 ? sel.slice(0, 220) + '…' : sel)}” <button id="clearQuote">&times;</button>` : '';
    quote.querySelector('#clearQuote')?.addEventListener('click', () => { selection = ''; quote.hidden = true; });
    if (sel && !input.value) input.value = 'Explain this in simpler words, with an example.';
    renderLog(); input.focus();
    loadChat(ctx).then(renderLog);
  }
  const diagrams = new Map(); // mermaid source -> svg, or null when it does not parse
  let diagramNo = 0;
  async function drawDiagram(src) {
    try {
      const { svg } = await mermaid.render(`chatdiagram${diagramNo++}`, src);
      diagrams.set(src, svg);
      return svg;
    } catch {
      document.querySelectorAll('body > [id^="dchatdiagram"], body > [id^="chatdiagram"]').forEach(x => x.remove()); // mermaid's error box
      diagrams.set(src, null);
      return null;
    }
  }
  // Deleting one message: the first click asks, a second click within 3 seconds deletes.
  log.addEventListener('click', async e => {
    const b = e.target.closest('.msgdel'); if (!b || !ctx) return;
    const c = ctx, h = chatOf(c), i = Number(b.dataset.del), m = h[i];
    if (!m || busy.has(keyOf(c))) return;
    if (!b.classList.contains('confirm')) {
      b.classList.add('confirm'); b.textContent = 'Delete?';
      setTimeout(() => { if (b.isConnected) { b.classList.remove('confirm'); b.innerHTML = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6"/></svg>'; } }, 3000);
      return;
    }
    const r = await api(`${chatUrl(c)}&index=${i}&role=${m.role}&len=${m.content.length}`, { method: 'DELETE' }).catch(() => null);
    if (r?.status === 409) { delete chats[keyOf(c)]; delete loads[keyOf(c)]; await loadChat(c); renderLog(); return toast('The chat changed. Reloaded it, try again.'); }
    if (!r?.ok) return toast('Could not delete. Is the server running?');
    h.splice(i, 1);
    renderLog();
  });
  function renderLog() {
    if (!ctx) return; // the reader left the lesson while an answer was arriving
    const h = chatOf(ctx);
    log.innerHTML = h.length ? h.map((m, i) => `<div class="msg ${m.role}${m.streaming ? ' streaming' : ''}">${m.streaming ? '' : `<button type="button" class="msgdel" data-del="${i}" title="Delete this message" aria-label="Delete this message"><svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6"/></svg></button>`}${m.role === 'assistant' ? marked.parse(m.content || '…') : escH(m.content)}</div>`).join('')
      : `<p class="exp">Ask anything about <b>${escH(ctx.title)}</b>. Tip: select text in the lesson and choose "Ask AI", or ask for a diagram.</p>`;
    // diagrams are drawn once the answer is complete; a half-written one would not parse
    log.querySelectorAll('.msg.assistant:not(.streaming) code.language-mermaid').forEach(code => {
      const src = code.textContent, pre = code.parentElement;
      if (diagrams.get(src) === null) return; // could not be drawn: the source stays visible
      const box = document.createElement('div');
      box.className = 'mermaid chat-diagram';
      pre.replaceWith(box);
      if (diagrams.has(src)) { box.innerHTML = diagrams.get(src); return; }
      box.textContent = 'Drawing diagram...';
      drawDiagram(src).then(svg => { if (svg) box.innerHTML = svg; else box.replaceWith(pre); });
    });
    log.querySelectorAll('pre code').forEach(b => hljs.highlightElement(b));
    log.scrollTop = log.scrollHeight;
  }

  panel.querySelector('#chatForm').addEventListener('submit', async e => {
    e.preventDefault();
    const c = ctx, q = input.value.trim(); if (!q || !c || busy.has(keyOf(c))) return;
    busy.add(keyOf(c)); input.value = '';
    // take the selection before waiting: the reader may move to another lesson meanwhile
    const sel = selection; selection = ''; quote.hidden = true;
    await loadChat(c); // the saved messages must be in place before this one is added
    const h = chatOf(c);
    h.push({ role: 'user', content: sel ? `About: "${sel.slice(0, 300)}"\n\n${q}` : q });
    const answer = { role: 'assistant', content: '', streaming: true }; h.push(answer);
    const show = () => { if (ctx && keyOf(ctx) === keyOf(c)) renderLog(); }; // never redraw another lesson's chat
    show();
    try {
      const r = await api('/api/chat', { method: 'POST', body: JSON.stringify({ course: c.course, lesson: c.lesson, selection: sel,
        // a saved chat can be long: send what the server uses, within its body limit
        messages: h.slice(0, -1).slice(-12).map(m => ({ role: m.role, content: m.content.slice(0, 4000) })) }) });
      if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || `HTTP ${r.status}`);
      const reader = r.body.getReader(), dec = new TextDecoder(); let buf = '';
      for (;;) {
        const { value, done } = await reader.read(); if (done) break;
        buf += dec.decode(value, { stream: true });
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const line = buf.slice(0, i); buf = buf.slice(i + 2);
          if (!line.startsWith('data:')) continue;
          const d = JSON.parse(line.slice(5));
          if (d.delta) { answer.content += d.delta; show(); }
          if (d.error) throw new Error(d.error);
        }
      }
    } catch (err) {
      answer.content = (answer.content ? answer.content + '\n\n' : '') + `_${err.message.includes('Failed to fetch') ? 'Cannot reach the server. Start it with npm start in server/.' : err.message}_`;
    } finally {
      delete answer.streaming;
      busy.delete(keyOf(c));
      show(); // draws any diagram in the finished answer
    }
  });

  // ---------- hooks used by app.js ----------
  const boardLesson = (c, l) => window.Board?.lesson(c, l);
  async function onLesson(course, lesson, title) {
    ctx = { course, lesson, title };
    boardLesson(course, lesson);
    fab.hidden = !panel.hidden;
    const body = document.getElementById('lessonBody');
    if (!body) return;
    const r = await api(`/api/highlights?course=${course}&lesson=${lesson}`).catch(() => null);
    if (r?.ok) applyAll(body, (await r.json()).reverse());
  }
  function leave() { boardLesson(); closeNote(); ctx = null; fab.hidden = true; showPanel(false); bar.hidden = true; input.value = ''; selection = ''; quote.hidden = true; log.innerHTML = ''; }

  async function highlightsPage(appEl, courses) {
    const r = await api('/api/highlights').catch(() => null);
    const list = r?.ok ? await r.json() : null;
    const title = Object.fromEntries(courses.map(c => [c.slug, c.title]));
    const groups = {};
    (list || []).forEach(h => (groups[h.course] ??= []).push(h));
    appEl.innerHTML = `<div class="home"><h1>My Highlights</h1>
      ${list === null ? '<p>Could not reach the server. Start it with <code>npm start</code> in <code>server/</code>.</p>' : ''}
      ${list && !list.length ? '<p>No highlights yet. Select text in any lesson and pick a colour.</p>' : ''}
      ${Object.entries(groups).map(([c, hs]) => `<div class="hl-group-head"><h2>${escH(title[c] || c)}</h2><a href="#/revise/${c}">Revision sheet &rarr;</a></div>${hs.map(h => `
        <div class="box hlrow"><blockquote class="q-${h.color}">${escH(h.text)}</blockquote>
          ${h.note ? `<p class="note">${escH(h.note)}</p>` : ''}
          <div class="meta"><a href="#/${c}/${h.lesson}">${escH(h.lessonTitle || h.lesson)}</a>
          <span>${new Date(h.createdAt).toLocaleDateString()}</span><button data-del="${escH(h.id)}">Delete</button></div></div>`).join('')}`).join('')}
    </div>`;
    appEl.querySelectorAll('[data-del]').forEach(b => b.onclick = async () => {
      await api(`/api/highlights/${b.dataset.del}`, { method: 'DELETE' }); b.closest('.hlrow').remove();
    });
  }

  return { onLesson, leave, highlightsPage };
})();
