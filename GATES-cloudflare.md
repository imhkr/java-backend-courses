# Private Cloudflare version of the course site

Design: Worker checks a password on every request; static files from `server/dist/public` (allowlist copy);
`/api/*` runs in one SQLite-backed Durable Object (30 s CPU on Free, plain Workers get 10 ms) holding the MongoDB
connection. Local Express server uses the same route code. One owner, so every browser sees the same chats.

- [x] G1 one set of route logic used by both the local server and the Worker
  EVIDENCE: server.js and worker.js both call handleApi from api.js; no route is defined elsewhere
- [x] G2 build output holds only index.html, site/ and courses/ (no secrets, no server code)
  EVIDENCE: dist/public top level courses, index.html, site; 0 files containing a real value from .env
- [x] G3 Worker refuses every path without the right password, and refuses to run with no or a short password
  EVIDENCE: 7 paths: no/wrong password 401, right 200 or 404; 'short' and empty SITE_PASSWORD give 503
- [x] G4 in local Cloudflare runtime: site, lesson, highlights add/note/delete, chat answer streams, chat saved and re-read, chat delete
  EVIDENCE: wrangler dev: patch 204, delete 204, stream done, saved 2 messages, after delete []
- [x] G5 same flows still work on the local server (port 8000), bound to this Mac only
  EVIDENCE: listening 127.0.0.1:8000; highlight and chat flows pass; partial answer (188 chars) saved when left early
- [x] G6 existing saved chats are still visible after the change (none lost)
  EVIDENCE: 'what-is-spring' chat (2 messages) handed to the owner and shown in the browser panel
- [x] G7 deploy steps written, secrets upload sends only the needed names; nothing deployed
  EVIDENCE: README section; secrets.mjs picks 10 settings + SITE_PASSWORD, no router/Kiro keys; only --dry-run run

Not covered: real deployment, free-plan limits in production, browser UI against the Worker itself.
