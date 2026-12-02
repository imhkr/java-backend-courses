# Deployment plan

## Where

| Part | Service | Cost |
|---|---|---|
| Site and lessons | Cloudflare Workers, Free plan (static assets) | free |
| `/api` (chat, highlights) | one Durable Object in the same Worker | free |
| Saved chats, highlights, progress | MongoDB Atlas free cluster (already connected) | free |
| Login | password checked by the Worker | free |
| Address | `https://java-backend-courses.<your-subdomain>.workers.dev` | free |

Not used: R2, D1, Workers Paid, a custom domain. **Never click "Upgrade to Workers Paid".**
On the free plan going over a limit gives an error, not a bill.

Limits that matter (checked 2026-12-01): 100,000 requests a day (every file counts, because the password is checked
first; plenty for one person), 20,000 files (about 1,700 now), 25 MiB per file, 10 ms CPU for the password check,
30 s CPU for the database part.

## Done already

- [x] `wrangler login` on this Mac
- [x] `SITE_PASSWORD` (generated) and a strong database password in `server/.env`
- [x] Atlas Network Access allows `0.0.0.0/0`
- [x] Worker tested in the local Cloudflare runtime; upload dry run: about 220 KB of code compressed, 31 MB of files

## Live

Deployed 2026-12-02: https://java-backend-courses.javabackend-server.workers.dev (all 10 smoke checks passed).

## First deploy

1. Wait for the writing batch to end.
2. Check the new lessons render (diagrams) on the local site.
3. Run `server/deploy.sh` and answer `yes`. It checks the lesson files, uploads, then sends only the settings the
   site needs (`secrets.mjs`; no AgentRouter, Kiro or DeepSeek keys).
   - The first time, Cloudflare may ask you to pick a `workers.dev` subdomain. It becomes part of the public address,
     so do not put anything private in it.
   - Between the upload and the settings the site answers 503 to everyone. That is expected.
4. Check it: `cd server && node --env-file=.env smoke.mjs https://...` (10 checks, never prints the password).
5. Open the address: any user name, your site password.

## Later

- New or changed lessons: run `server/deploy.sh` again.
- Change the password: edit `server/.env`, run `server/deploy.sh`.
- Undo a bad deploy: `cd server && npx wrangler@4.170.0 rollback`
- Take the site down: `cd server && npx wrangler@4.170.0 delete`
- Stop this Mac's access to Cloudflare: `npx wrangler@4.170.0 logout`

## Backup (separate step, not done)

The lessons exist only on this Mac until they are committed and pushed to a **private** GitHub repository.
`server/.env` and `server/data/` are git-ignored; keep your own copy of the passwords.

## Not verified

A real deployment, startup time and CPU use on Cloudflare, and the Atlas connection from Cloudflare's network.

## Friend accounts

You: any user name with `SITE_PASSWORD`. A friend: their own name and password, and only their own chats,
highlights and progress. They use your AI keys for chat. In `server/`:

    node --env-file=.env user.mjs add rahul      # password goes to the clipboard
    node --env-file=.env user.mjs remove rahul   # or: list
    ./deploy.sh
