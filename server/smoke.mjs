// Checks a running Worker. Never prints the password.
//   node --env-file=.env smoke.mjs https://java-backend-courses.<your-subdomain>.workers.dev
const base = process.argv[2]?.replace(/\/$/, '');
const password = process.env.SITE_PASSWORD;
if (!base || !password || !/^(https:\/\/|http:\/\/(localhost|127\.0\.0\.1)[:/])/.test(base)) {
  console.error('usage: node --env-file=.env smoke.mjs https://...  (needs SITE_PASSWORD; plain http only for localhost)');
  process.exit(2);
}
const auth = { Authorization: `Basic ${Buffer.from(`owner:${password}`).toString('base64')}`, 'X-User-Id': 'smoke-test' };
let failed = 0;
async function check(name, path, expect, init = {}) {
  try {
    const r = await fetch(base + path, { redirect: 'follow', signal: AbortSignal.timeout(90_000), ...init, headers: init.headers ?? auth });
    const body = await r.text();
    const ok = expect(r.status, body);
    if (!ok) failed++;
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${name} (${r.status})`);
  } catch (e) {
    failed++;
    console.log(`FAIL ${name} (${e.name})`);
  }
}

// a lesson name that does not exist, so no real chat is ever touched
const chat = '/api/chat?course=spring-framework&lesson=deploy-smoke-test';
await check('refused without password', '/', s => s === 401, { headers: {} });
await check('refused with wrong password', '/', s => s === 401, { headers: { Authorization: `Basic ${btoa('owner:wrong-password-value')}` } });
await check('home page', '/', (s, b) => s === 200 && b.includes('id="app"'));
await check('a lesson', '/courses/spring-framework/lessons/what-is-spring.md', (s, b) => s === 200 && b.startsWith('#'));
await check('server files hidden', '/server/.env', s => s === 404);
await check('search index', '/courses/search-index.json', (s, b) => s === 200 && b.startsWith('[{'));
await check('database reads', chat, (s, b) => s === 200 && b.startsWith('['));
await check('board reads', '/api/board?course=spring-framework&lesson=deploy-smoke-test', (s, b) => s === 200 && b.includes('"items"'));
await check('progress reads', '/api/progress', (s, b) => s === 200 && b.startsWith('['));
await check('AI answers', '/api/chat', (s, b) => s === 200 && b.includes('"delta"') && !b.includes('"error"'), {
  method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' },
  body: JSON.stringify({ course: 'spring-framework', lesson: 'deploy-smoke-test', messages: [{ role: 'user', content: 'Reply with the single word OK.' }] }),
});
await check('chat was saved', chat, (s, b) => s === 200 && b.includes('assistant'));
await check('test chat removed', chat, s => s === 204, { method: 'DELETE' });
console.log(failed ? `${failed} check(s) failed` : 'all checks passed');
process.exit(failed ? 1 : 0);
