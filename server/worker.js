// Cloudflare entry. Every request needs the password. Files come from the build output; /api runs in one
// Durable Object, which has 30 s of CPU on the free plan (a plain Worker gets 10 ms, too little to log in to MongoDB).
import { DurableObject } from 'cloudflare:workers';
import { handleApi } from './api.js';
import { mongoStore } from './mongo-store.js';

const MIN_PASSWORD = 16;

async function authorized(request, password) {
  const [scheme, encoded] = (request.headers.get('authorization') ?? '').split(' ');
  if (scheme !== 'Basic' || !encoded) return false;
  let given;
  try { given = atob(encoded); } catch { return false; }
  given = given.slice(given.indexOf(':') + 1); // the user name is ignored
  const digest = (s) => crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return crypto.subtle.timingSafeEqual(await digest(given), await digest(password));
}

export class Api extends DurableObject {
  fetch(request) {
    return this.store().then(store => handleApi(request, {
      store,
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
    if (!(await authorized(request, env.SITE_PASSWORD))) {
      return new Response('Password required.', { status: 401, headers: { 'WWW-Authenticate': 'Basic realm="courses", charset="UTF-8"' } });
    }
    if (new URL(request.url).pathname.startsWith('/api/')) return env.API.get(env.API.idFromName('api')).fetch(request);
    return env.ASSETS.fetch(request);
  },
};
