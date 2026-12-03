# Java Backend Courses

A private study site for Java backend, SDE and AI engineer interview preparation: 20 courses and 588 lessons, each
with diagrams, an "Under the Hood" section, a quiz and 15 interview questions.

Live: https://java-backend-courses.javabackend-server.workers.dev (password protected)

The lessons are AI-written. They went through format, Java compile and YAML checks, an AI fact-check review and an
AI overview rating, but code was not run and most lessons have not been read by a person. Treat them as study notes.

## Learning path

1. **Foundations:** Core Java, Git/Maven/Gradle, SQL, Web and networking
2. **Spring core:** Spring Framework, Spring Boot, JPA/Hibernate, Spring Security, Testing
3. **Design and data at scale:** Design patterns, Redis, Kafka
4. **Distributed systems and AI:** Spring Cloud and microservices, Spring AI
5. **Ship and run it:** Linux, Docker, Kubernetes, GitHub Actions, Observability, AWS

## Features

**Reading**
- Dashboard with stages, progress and "continue where you left off"
- Collapsible sidebar with completion ticks
- Text size A− / A+, and focus mode (button or `F`, `Esc` leaves)
- Search across the full text of all lessons (`/`), with quoted phrases

**Highlights and revision**
- 8 highlight colors: yellow, green, blue, pink, orange, purple, teal, red
- Notes on any highlight
- Revision sheet per course: all highlights and notes, print or save as PDF

**AI tutor**
- A separate chat for each lesson, kept until you delete it
- Delete a single message or the whole chat
- Draws diagrams in answers
- Resize by dragging the left edge, reset size, full screen

**Drawing board** (one per lesson, kept until you delete it)
- Pen, line, arrow, box, ellipse, text and sticky notes; move, resize, erase, undo
- Select text in a lesson and choose "Board" to pin it as a note
- Ask the AI to draw a diagram onto the board: one model draws, two others check it (core idea present, easy to follow), the drawer fixes what they report

**Practice**
- Quizzes that keep your answers and best score
- Interview practice: a missed question returns in 10 minutes, a known one after 1, 3, 7, 16 and then 35 days

## Accounts

The live site has one admin and optional friend accounts. Everyone sees the lessons. Chats, highlights, notes and
progress are private to each account.

- **Admin:** any user name with `SITE_PASSWORD`
- **Friend:** their own user name and password

Manage friends from `server/`, then publish:

```bash
node --env-file=.env user.mjs add rahul      # new password is copied to the clipboard
node --env-file=.env user.mjs remove rahul   # their saved data is kept
node --env-file=.env user.mjs list
./deploy.sh
```

Friends use the admin's AI keys for chat. Do not share one browser between accounts: completed-lesson ticks stored
in the browser are copied into whoever signs in. The local server has no accounts; it is always the admin.

## Run locally

```bash
cd server && npm install && npm start     # http://localhost:8000, this Mac only
```

Settings are in `server/.env` (git-ignored): AI keys (`COARENA_*`, `TOKENHARBOR_*`, and `COURSE_EXPERIENTIAL_KEY` as the last-resort backup), `MONGODB_URI`, `SITE_PASSWORD`,
`SITE_USERS`. Without `MONGODB_URI`, data is saved as JSON files in `server/data/`.

## Deploy

Cloudflare Workers free plan with MongoDB Atlas. Run `server/deploy.sh`. Details, rollback and checks are in
[DEPLOY.md](DEPLOY.md).

## Layout

| Path | Contents |
|---|---|
| `courses/<course>/` | `lessons/`, `quizzes/`, `interview/`, `thumbs/`, `course.json`; order is in `courses/index.json` |
| `site/`, `index.html` | the web app, no build step |
| `server/` | local server, Cloudflare Worker, shared API (`api.js`), deploy and account scripts |
| `tools/` | lesson generation, review and search index |

## Lesson tools

```bash
tools/batch.sh [hours]                                                  # write and review pending lessons
node --env-file=server/.env tools/generate.mjs --progress               # status
node --env-file=server/.env tools/generate.mjs --only course/slug       # rebuild one lesson
node --env-file=server/.env tools/generate.mjs --new-quiz course/slug   # rewrite only a quiz
node --env-file=server/.env tools/generate.mjs --overview               # rate every lesson -> tools/overview-report.md
node --env-file=server/.env tools/generate.mjs --improve                # revise lessons rated WEAK
```

Generation needs JDK 25, Maven and the model CLIs and keys it uses. `--overview` and `--improve` spend paid credits.
