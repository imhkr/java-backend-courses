# Java Backend Courses

Original courses on Spring Framework, Spring Boot, JPA/Hibernate, and Spring Cloud (Eureka etc.),
laid out like AlgoMaster's course pages (roadmap grid, chapters, lessons, 10-question quizzes).

Run: `cd server && npm install && npm start`, then open http://localhost:8000

- `docs/FORMAT.md` lesson format spec
- `docs/validate.py` format check
- `docs/gen_roadmaps.py` regenerates `courses/*/course.json` (chapter and lesson list)
- `courses/<course>/{lessons,quizzes,interview,thumbs}/<slug>.*` lesson content

## Generating lessons

```bash
tools/batch.sh          # 5 hour batch
```

Needs JDK 25, Maven, a signed-in `mlai` CLI, and `HMS_*` / `TOKENHARBOR_*` keys in `server/.env`.
Main Java stacks: `mlai` Sol writes the lesson body and `mlai` Opus fact-checks it with web lookup, while the account's
100 daily task starts last. DeepSeek writes everything else, takes over when they run out, and reviews with a second
call confirming each correction. Format, `javac` and YAML checks run locally.
Findings go to `tools/audit-report.md`.

`tools/coverage.json` lists points a lesson must cover (taken as topics from the owner's class notes, in our own
words; the notes are not in the repo). Editing a list rebuilds that lesson.

It skips finished lessons, so rerun it after a quota stop. `tools/status.json` records the
models used and anything still failing (`needs-fix`). Generated lessons are compile checked only:
nothing is executed and no person has read most of them. Treat them as study notes, not as an authority.

## AI tutor and highlights (needs the Node server)
```
cd server && npm install && npm start     # http://localhost:8000
```
- `server/.env` holds the AI keys (Coarena, rotated, then TokenHarbor as fallback) and `MONGODB_URI`. It is git-ignored.
- Without `MONGODB_URI`, highlights are saved to `server/data/highlights.json` and AI chats to `server/data/chats.json`. Put your Atlas connection string there to use MongoDB.
- Each lesson has its own chat. Nothing removes it except the delete icon in the chat panel.
- Completed ticks, quiz answers and interview practice ratings are saved too (`site/progress.js`, `/api/progress`).
- `#/practice`: interview questions from completed lessons or a whole course; a missed one returns in 10 minutes,
  a known one after 1, 3, 7, 16 and then 35 days.
- There is one owner: every browser sees the same highlights and chats. The local server has no password, so it
  listens on this Mac only. `server/api.js` holds the routes for both the local server and Cloudflare.

## Private live site on Cloudflare (free plan)

`server/worker.js` asks for a password (`SITE_PASSWORD`, 16+ characters) on every request and serves only
`index.html`, `site/` and `courses/` (copied to `server/dist/public` by `build.mjs`). Chats stay in MongoDB.
Do not click "Upgrade to Workers Paid": on the free plan a limit gives an error, not a bill.

The plan, first deploy and later updates are in [DEPLOY.md](DEPLOY.md): `server/deploy.sh`.

## Run the rewrite in batches

    tools/batch.sh          # 5 hour batch; tools/batch.sh 2 for 2 hours
    node --env-file=server/.env tools/generate.mjs --progress

Finished lessons are saved as they complete, so the Mac can be shut down between batches. A shutdown during a batch loses only the lessons then in progress.

## Courses

`tools/add_courses.py` and `tools/fill_gaps.py` add the courses and topics beyond Spring and JPA.
