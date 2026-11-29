// AI tutor chat + highlights. Loaded after app.js; app.js calls Features.onLesson(course, lesson).
const Features = (() => {
  const uid = localStorage.getItem('uid') || (() => { const v = crypto.randomUUID(); localStorage.setItem('uid', v); return v; })();
  const api = (url, opts = {}) => fetch(url, { ...opts, headers: { 'Content-Type': 'application/json', 'X-User-Id': uid, ...(opts.headers || {}) } });
  const escH = (s) => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  let ctx = null; // { course, lesson, title }
  const chats = {}; // per-lesson chat history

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
      if (b < n.data.length) n.splitText(b);
      if (a > 0) n = n.splitText(a);
      const m = document.createElement('mark');
      m.className = `hl hl-${h.color}`; m.dataset.id = h.id; m.title = h.note || 'Click to edit or remove';
      n.parentNode.insertBefore(m, n); m.append(n);
    }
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

  // ---------- selection toolbar ----------
  const bar = document.createElement('div');
  bar.className = 'hl-ui selbar'; bar.hidden = true;
  bar.innerHTML = `${['yellow', 'green', 'blue', 'pink'].map(c => `<button class="dot hl-${c}" data-c="${c}" title="Highlight"></button>`).join('')}
    <button data-act="ask">Ask AI</button><button data-act="copy">Copy</button>`;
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
    bar.style.left = `${Math.max(8, rect.left + scrollX + rect.width / 2 - 110)}px`;
    bar.hidden = false;
  }
  document.addEventListener('mouseup', () => setTimeout(onSelect, 0));
  document.addEventListener('keyup', e => { if (e.shiftKey) onSelect(); });

  bar.addEventListener('mousedown', e => e.preventDefault()); // keep the selection alive
  bar.addEventListener('click', async e => {
    const b = e.target.closest('button'); if (!b || !pending || !ctx) return;
    const p = pending;
    if (b.dataset.act === 'copy') { await navigator.clipboard.writeText(p.text); }
    else if (b.dataset.act === 'ask') { openChat(p.text); }
    else if (b.dataset.c) {
      const body = document.getElementById('lessonBody');
      const full = fullText(textNodes(body));
      const payload = { course: ctx.course, lesson: ctx.lesson, lessonTitle: ctx.title, text: p.text, color: b.dataset.c,
        prefix: full.slice(Math.max(0, p.start - 40), p.start), suffix: full.slice(p.end, p.end + 40) };
      const r = await api('/api/highlights', { method: 'POST', body: JSON.stringify(payload) }).catch(() => null);
      if (!r?.ok) { toast('Could not save highlight. Is the server running (npm start)?'); }
      else { const h = await r.json(); wrap(textNodes(body), p.start, p.end, h); toast('Highlight saved'); }
    }
    getSelection().removeAllRanges(); bar.hidden = true; pending = null;
  });

  // Clicking an existing highlight: add a note or remove it.
  document.addEventListener('click', async e => {
    const m = e.target.closest('mark.hl'); if (!m || !getSelection().isCollapsed) return;
    const id = m.dataset.id;
    const choice = prompt('Add a note to this highlight (leave empty and press OK to keep it), or type "delete" to remove it:', m.title === 'Click to edit or remove' ? '' : m.title);
    if (choice === null) return;
    if (choice.trim().toLowerCase() === 'delete') {
      await api(`/api/highlights/${id}`, { method: 'DELETE' });
      document.querySelectorAll(`mark.hl[data-id="${CSS.escape(id)}"]`).forEach(x => x.replaceWith(...x.childNodes));
      toast('Highlight removed');
    } else if (choice.trim()) {
      await api(`/api/highlights/${id}`, { method: 'PATCH', body: JSON.stringify({ note: choice.trim() }) });
      document.querySelectorAll(`mark.hl[data-id="${CSS.escape(id)}"]`).forEach(x => (x.title = choice.trim()));
      toast('Note saved');
    }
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
  panel.innerHTML = `<header><b>AI Tutor</b><span id="chatScope"></span><button id="chatClose" title="Close">&times;</button></header>
    <div id="chatLog"></div>
    <div id="chatQuote" hidden></div>
    <form id="chatForm"><textarea id="chatIn" rows="2" placeholder="Ask about this lesson..."></textarea><button class="btn">Send</button></form>`;
  document.body.append(fab, panel);
  const log = panel.querySelector('#chatLog'), input = panel.querySelector('#chatIn'), quote = panel.querySelector('#chatQuote');
  let selection = '';
  let busy = false;

  fab.onclick = () => openChat();
  panel.querySelector('#chatClose').onclick = () => { panel.hidden = true; fab.hidden = !ctx; };
  input.addEventListener('keydown', e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); panel.querySelector('#chatForm').requestSubmit(); } });

  function openChat(sel = '') {
    if (!ctx) return;
    panel.hidden = false; fab.hidden = true;
    selection = sel;
    quote.hidden = !sel;
    quote.innerHTML = sel ? `<span>About the selected text:</span> “${escH(sel.length > 220 ? sel.slice(0, 220) + '…' : sel)}” <button id="clearQuote">&times;</button>` : '';
    quote.querySelector('#clearQuote')?.addEventListener('click', () => { selection = ''; quote.hidden = true; });
    if (sel && !input.value) input.value = 'Explain this in simpler words, with an example.';
    renderLog(); input.focus();
  }
  function history() { return (chats[`${ctx.course}/${ctx.lesson}`] ??= []); }
  function renderLog() {
    const h = history();
    log.innerHTML = h.length ? h.map(m => `<div class="msg ${m.role}">${m.role === 'assistant' ? marked.parse(m.content || '…') : escH(m.content)}</div>`).join('')
      : `<p class="exp">Ask anything about <b>${escH(ctx.title)}</b>. Tip: select text in the lesson and choose "Ask AI".</p>`;
    log.querySelectorAll('pre code').forEach(b => hljs.highlightElement(b));
    log.scrollTop = log.scrollHeight;
  }

  panel.querySelector('#chatForm').addEventListener('submit', async e => {
    e.preventDefault();
    const q = input.value.trim(); if (!q || busy || !ctx) return;
    busy = true; input.value = '';
    const h = history();
    h.push({ role: 'user', content: selection ? `About: "${selection.slice(0, 300)}"\n\n${q}` : q });
    const answer = { role: 'assistant', content: '' }; h.push(answer); renderLog();
    const sel = selection; selection = ''; quote.hidden = true;
    try {
      const r = await api('/api/chat', { method: 'POST', body: JSON.stringify({ course: ctx.course, lesson: ctx.lesson, selection: sel, messages: h.slice(0, -1) }) });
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
          if (d.delta) { answer.content += d.delta; renderLog(); }
          if (d.error) throw new Error(d.error);
        }
      }
    } catch (err) {
      answer.content = (answer.content ? answer.content + '\n\n' : '') + `_${err.message.includes('Failed to fetch') ? 'Cannot reach the server. Start it with npm start in server/.' : err.message}_`;
      renderLog();
    } finally { busy = false; }
  });

  // ---------- hooks used by app.js ----------
  async function onLesson(course, lesson, title) {
    ctx = { course, lesson, title };
    fab.hidden = !panel.hidden;
    const body = document.getElementById('lessonBody');
    if (!body) return;
    const r = await api(`/api/highlights?course=${course}&lesson=${lesson}`).catch(() => null);
    if (r?.ok) applyAll(body, (await r.json()).reverse());
  }
  function leave() { ctx = null; fab.hidden = true; panel.hidden = true; bar.hidden = true; }

  async function highlightsPage(appEl, courses) {
    const r = await api('/api/highlights').catch(() => null);
    const list = r?.ok ? await r.json() : null;
    const title = Object.fromEntries(courses.map(c => [c.slug, c.title]));
    const groups = {};
    (list || []).forEach(h => (groups[h.course] ??= []).push(h));
    appEl.innerHTML = `<div class="home"><h1>My Highlights</h1>
      ${list === null ? '<p>Could not reach the server. Start it with <code>npm start</code> in <code>server/</code>.</p>' : ''}
      ${list && !list.length ? '<p>No highlights yet. Select text in any lesson and pick a colour.</p>' : ''}
      ${Object.entries(groups).map(([c, hs]) => `<h2>${escH(title[c] || c)}</h2>${hs.map(h => `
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
