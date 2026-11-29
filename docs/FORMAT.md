# Lesson format spec (writer + reviewer contract)

All content is original. Match AlgoMaster's *structure and tone*, never its text.

## Tech baseline (Nov 2026)
Java 25 (LTS), Spring Boot 4.1, Spring Framework 7, Spring Security 7, Spring Data 2026.x,
Hibernate ORM 7, Jakarta EE 11 (`jakarta.*` imports only, never `javax.*` except JDK classes
like `javax.sql.DataSource`), Jackson 3, Spring Cloud 2025.1 (Oakwood), JUnit 5/6,
Testcontainers 2, Maven examples. Boot 4 notes: modular starters (`spring-boot-starter-webmvc`),
`@MockitoBean` (not `@MockBean`), `RestClient`/HTTP interfaces over `RestTemplate`,
API versioning and `@Retryable` resilience in Framework 7.
If unsure whether an API exists in these versions, avoid it or use the long-stable form.

## Files per lesson
```
courses/<course>/lessons/<lesson-slug>.md     # body
courses/<course>/quizzes/<lesson-slug>.json   # exactly 10 questions
courses/<course>/thumbs/<lesson-slug>.svg     # card thumbnail
```

## Lesson body (Markdown)
- Starts with `# <Lesson Title>`, no "In this lesson you will" boilerplate.
- Opening: 3–6 short paragraphs telling a concrete story/problem the topic solves.
- `##` sections, 5–9 of them. Arc: problem → core idea (one bolded one-sentence definition)
  → how it works → code → pitfalls/production → what it is not → short "Summary" (2 paragraphs).
- At least one ```mermaid diagram, followed by one sentence explaining it.
- Concept lists use bold lead-ins on their own line, then a paragraph.
- Code: complete, compilable Java 25, packages `com.example.<area>`, `application.yml` config,
  output in ```text blocks. Records, constructor injection. No field injection except to show why it is bad.
- Callouts: `> **Note:**`, `> **Tip:**`, `> **Warning:**`, `> **Interview:**`, 2–4 per lesson.
- Length: 1,800–3,000 words. Dense, specific, zero filler. Senior-engineer voice, plain words,
  no "delve/leverage/robust/seamless", no emoji.

## Quiz JSON
```json
{ "title": "<Lesson Title> Quiz",
  "questions": [ { "q": "…", "options": ["…","…","…","…"], "answer": 2, "explanation": "…" } ] }
```
10 questions, 4 options, 0-based `answer`. Mix concept, code-output, find-the-bug, scenario.
Plausible distractors, varied answer positions.

## Thumbnail SVG
viewBox `0 0 280 160`, bg `#0b0b0b`, thin strokes, palette `#22d3ee #0ea5e9 #14b8a6 #10b981`,
dashed connectors, monospace labels 9–12px, tiny diagram of the idea, no text > 4 words.

## Reviewer checklist
1. Technically correct for the baseline; code compiles in your head. No removed APIs.
2. Structure matches this spec; mermaid parses; quiz valid, answers correct.
3. No filler, no banned words, no copied third-party prose.
4. Fix problems directly in the files, then report what changed.
