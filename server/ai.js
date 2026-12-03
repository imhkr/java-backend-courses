// OpenAI-compatible streaming chat with provider fallback:
// Coarena keys (rotated) first, then TokenHarbor. Keys are never logged.
const routes = () => {
  const out = [];
  const cBase = process.env.COARENA_BASE_URL, cModel = process.env.COARENA_CHAT_MODEL || 'gpt-6-luna';
  const cKeys = Object.keys(process.env).filter(k => /^COARENA_API_KEY_\d+$/.test(k)).sort().map(k => process.env[k]).filter(Boolean);
  // Start at a rotating offset so load spreads across keys.
  const start = cKeys.length ? routes.n++ % cKeys.length : 0;
  for (let i = 0; i < cKeys.length; i++) out.push({ name: `coarena#${(start + i) % cKeys.length + 1}`, base: cBase, key: cKeys[(start + i) % cKeys.length], model: cModel });
  const tBase = process.env.TOKENHARBOR_BASE_URL, tKey = process.env.TOKENHARBOR_API_KEY;
  if (tBase && tKey) {
    out.push({ name: 'tokenharbor', base: tBase, key: tKey, model: process.env.TOKENHARBOR_CHAT_MODEL || 'qwen3.7-flash' });
    out.push({ name: 'tokenharbor-fallback', base: tBase, key: tKey, model: 'deepseek-v4.1-flash-1017' });
  }
  // last resort, free tier: the same model as the main route, on Experiential Labs
  const x = process.env.COURSE_EXPERIENTIAL_KEY;
  if (x) out.push({ name: 'experiential', base: 'https://api.experientiallabs.ai/v1', key: x, model: 'gpt-6-luna:free' });
  return out.filter(r => r.base);
};
routes.n = 0;

// info.route is set to the model that answered. `only`: ask that model on the Coarena keys and nothing else.
export async function* chatStream(messages, signal, info = {}, only = null) {
  const tried = [];
  const list = only ? routes().filter(r => r.name.startsWith('coarena')).map(r => ({ ...r, model: only })) : routes();
  for (const r of list) {
    let res;
    try {
      res = await fetch(`${r.base}/chat/completions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${r.key}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: r.model, messages, stream: true, temperature: 0.3, max_tokens: 1800 }),
        signal: AbortSignal.any([signal, AbortSignal.timeout(45_000)]),
      });
    } catch (e) {
      if (signal.aborted) throw e;
      tried.push(`${r.name}:network`); continue;
    }
    if (!res.ok || !res.body) { tried.push(`${r.name}:${res.status}`); await res.body?.cancel(); continue; }

    let sent = false, buf = '';
    const dec = new TextDecoder();
    for await (const chunk of res.body) {
      buf += dec.decode(chunk, { stream: true });
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (data === '[DONE]') { info.route = r.model; console.log(`[ai] answered by ${r.name} (${r.model})${tried.length ? ` after ${tried.join(', ')}` : ''}`); return; }
        try {
          const delta = JSON.parse(data).choices?.[0]?.delta?.content;
          if (delta) { sent = true; yield delta; }
        } catch { /* ignore keep-alives / partial frames */ }
      }
    }
    if (sent) { info.route = r.model; console.log(`[ai] answered by ${r.name} (${r.model})${tried.length ? ` after ${tried.join(', ')}` : ''}`); return; }
    tried.push(`${r.name}:empty`);
  }
  throw new Error(`all AI routes failed (${tried.join(', ') || 'none configured'})`);
}
