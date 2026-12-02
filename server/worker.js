// Cloudflare entry. Every request needs the password. Files come from the build output; /api runs in one
// Durable Object, which has 30 s of CPU on the free plan (a plain Worker gets 10 ms, too little to log in to MongoDB).
import { DurableObject } from 'cloudflare:workers';
import { handleApi } from './api.js';
import { mongoStore } from './mongo-store.js';

const MIN_PASSWORD = 16;

// Returns the account behind the password: 'owner' for the site password (any user name), 'u-<name>' for a friend in
// SITE_USERS ("name:password,name2:password"; that user name only), or null.
async function account(request, env) {
  const [scheme, encoded] = (request.headers.get('authorization') ?? '').split(' ');
  if (scheme !== 'Basic' || !encoded) return null;
  let given;
  try { given = atob(encoded); } catch { return null; }
  const colon = given.indexOf(':');
  if (colon < 0) return null;
  const name = given.slice(0, colon).trim().toLowerCase(), password = given.slice(colon + 1);
  const digest = (s) => crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  const same = async (a, b) => crypto.subtle.timingSafeEqual(await digest(a), await digest(b));
  for (const entry of (env.SITE_USERS ?? '').split(',')) {
    const [user, ...rest] = entry.split(':'), theirs = rest.join(':');
    if (user === name && theirs.length >= MIN_PASSWORD && await same(password, theirs)) return `u-${user}`;
  }
  return (await same(password, env.SITE_PASSWORD)) ? 'owner' : null;
}

export class Api extends DurableObject {
  fetch(request) {
    return this.store().then(store => handleApi(request, {
      store,
      user: request.headers.get('x-site-user'),
      lessonText: async (course, lesson) => {
        const r = await this.env.ASSETS.fetch(`https://assets.local/courses/${course}/lessons/${lesson}.md`);
        return r.ok ? r.text() : '';
      },
      waitUntil: (p) => this.ctx.waitUntil(p),
    })).catch(e => {
      console.error('[db]', e.name, e.codeName ?? '');
      return new Response(JSON.stringify({ error: 'database unavailable' }), { status: 503, headers: { 'Content-Type': 'application/json' } });
    });
  }

  // one connection, reused while the object stays awake; a failed attempt is retried on the next request
  store() {
    this.connecting ??= mongoStore(this.env.MONGODB_URI, this.env.MONGODB_DB, { maxPoolSize: 1, minPoolSize: 0, maxIdleTimeMS: 20_000 })
      .catch(e => { this.connecting = undefined; throw e; });
    return this.connecting;
  }
}

export default {
  async fetch(request, env) {
    // fail closed: without a long password nothing is served
    if (!env.SITE_PASSWORD || env.SITE_PASSWORD.length < MIN_PASSWORD) {
      return new Response(`Set the SITE_PASSWORD secret (at least ${MIN_PASSWORD} characters).`, { status: 503 });
    }
    const user = await account(request, env);
    if (!user) {
      return new Response('Password required.', { status: 401, headers: { 'WWW-Authenticate': 'Basic realm="courses", charset="UTF-8"' } });
    }
    if (new URL(request.url).pathname.startsWith('/api/')) {
      const forwarded = new Request(request);
      forwarded.headers.set('x-site-user', user); // replaces anything the browser sent
      return env.API.get(env.API.idFromName('api')).fetch(forwarded);
    }
    return env.ASSETS.fetch(request);
  },
};
