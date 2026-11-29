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
node --env-file=server/.env tools/generate.mjs --concurrency 4
```

Per lesson: learner brief, writer model, format checks and a real `javac` compile (JDK 25 and Maven
needed), reviewer model, 10 MCQs kept only if a second model solves them the same way, 8 interview
questions. Audit pass (run after generation): an auditor model reports errors, a separate corrector confirms them
before any edit, and quiz keys are replaced only when two models disagree with them. Findings go to
`tools/audit-report.md`.

```bash
node --env-file=server/.env tools/generate.mjs --audit --concurrency 4
```

`tools/coverage.json` lists points a lesson must cover (taken as topics from the owner's class notes, in our own
words; the notes are not in the repo). Editing a list rebuilds that lesson.

It skips finished lessons, so rerun it after a quota stop. `tools/status.json` records the
models used and anything still failing (`needs-fix`). Generated lessons are compile checked only:
nothing is executed and no person has read most of them.

## AI tutor and highlights (needs the Node server)
```
cd server && npm install && npm start     # http://localhost:8000
```
- `server/.env` holds the AI keys (Coarena, rotated, then TokenHarbor as fallback) and `MONGODB_URI`. It is git-ignored.
- Without `MONGODB_URI`, highlights are saved to `server/data/highlights.json`. Put your Atlas connection string there to use MongoDB.
- Users are anonymous: each browser gets a random id in localStorage. There are no logins yet.
