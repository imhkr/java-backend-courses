# Java Backend Courses

Original courses on Spring Framework, Spring Boot, JPA/Hibernate, and Spring Cloud (Eureka etc.),
laid out like AlgoMaster's course pages (roadmap grid, chapters, lessons, 10-question quizzes).

Run: `python3 -m http.server 8000` in this folder, then open http://localhost:8000

- `docs/FORMAT.md` lesson format spec used by the writer and reviewer agents
- `docs/gen_roadmaps.py` regenerates `courses/*/course.json` (chapter and lesson list)
- `courses/<course>/{lessons,quizzes,thumbs}/<slug>.*` lesson content

## AI tutor and highlights (needs the Node server)
```
cd server && npm install && npm start     # http://localhost:8000
```
- `server/.env` holds the AI keys (Coarena, rotated, then TokenHarbor as fallback) and `MONGODB_URI`. It is git-ignored.
- Without `MONGODB_URI`, highlights are saved to `server/data/highlights.json`. Put your Atlas connection string there to use MongoDB.
- Users are anonymous: each browser gets a random id in localStorage. There are no logins yet.
