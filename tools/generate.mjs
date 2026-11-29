// Content pipeline: learner brief -> writer -> format and compile checks -> reviewer (another model)
// -> quiz checked by blind solving -> interview answers fact-checked -> diagrams.
// Resumable: finished lessons are skipped. Keys come from server/.env and are never printed.
//
//   node --env-file=server/.env tools/generate.mjs [--only course/slug,..] [--limit N] [--concurrency 3]
//        [--writer provider:model] [--self-test]
import { appendFileSync, readFileSync, writeFileSync, mkdirSync, existsSync, rmSync, cpSync, readdirSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const E = process.env;
const args = Object.fromEntries(process.argv.slice(2).join(' ').split('--').filter(Boolean).map(a => {
  const [k, ...v] = a.trim().split(' '); return [k, v.join(' ') || true];
}));
const JAVA_HOME = E.JAVA_HOME || '/opt/homebrew/opt/openjdk@25/libexec/openjdk.jdk/Contents/Home';
const read = (p) => readFileSync(path.join(ROOT, p), 'utf8');
const readJSON = (p) => JSON.parse(read(p));
const write = (p, s) => { mkdirSync(path.dirname(path.join(ROOT, p)), { recursive: true }); writeFileSync(path.join(ROOT, p), s); };
const has = (p) => existsSync(path.join(ROOT, p));

// ---------------------------------------------------------------- model routes
const coKeys = [1, 2, 3, 4].map(i => E[`COARENA_API_KEY_${i}`]).filter(Boolean);
const route = (spec) => {
  const [p, model] = spec.split(':');
  const keys = p === 'co' ? coKeys : [E.TOKENHARBOR_API_KEY].filter(Boolean);
  const base = p === 'co' ? E.COARENA_BASE_URL : E.TOKENHARBOR_BASE_URL;
  return keys.map((key, i) => ({ id: `${spec}#${i + 1}`, spec, base, key, model }));
};
const ROLES = {
  writer: [args.writer, 'th:claude-haiku-5.5', 'co:gemini-3-8-flash', 'th:deepseek-v4.1-flash-1017', 'co:gpt-6-luna'].filter(Boolean),
  reviewer: ['co:gpt-6-luna', 'th:gpt-6-luna', 'co:gemini-3-8-flash', 'th:deepseek-v4.1-flash-1017'],
  auditor: ['co:deepseek-v4-1-flash-1017', 'th:deepseek-v4.1-flash-1017', 'co:gemini-3-8-flash', 'th:mimo-v2.5-pro'],
  corrector: ['co:gpt-6-luna', 'th:gpt-6-luna', 'th:claude-haiku-5.5'],
  solver: ['co:gemini-3-8-flash', 'co:deepseek-v4-1-flash-1017', 'th:deepseek-v4.1-flash-1017', 'co:gpt-6-luna'],
};
const dead = new Set();
const usage = {};
let turn = 0;
class OutOfQuota extends Error {}
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function llm(role, system, user, maxTokens = 16000) {
  const problems = [];
  for (let attempt = 0; attempt < 4; attempt++) {
    for (const spec of ROLES[role]) {
      const keys = route(spec).filter(r => !dead.has(r.id));
      if (!keys.length) continue;
      const r = keys[turn++ % keys.length];
      try {
        const res = await fetch(`${r.base}/chat/completions`, {
          method: 'POST', signal: AbortSignal.timeout(600_000),
          headers: { Authorization: `Bearer ${r.key}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: r.model, stream: true, temperature: 0.3, max_tokens: maxTokens,
            messages: [{ role: 'system', content: system }, { role: 'user', content: user }] }),
        });
        if (!res.ok) {
          const body = (await res.text()).slice(0, 200);
          if ([401, 402, 403].includes(res.status)) { dead.add(r.id); console.log(`  route off ${r.id}: ${res.status} ${body.replace(/\s+/g, ' ').slice(0, 120)}`); }
          problems.push(`${r.id}:${res.status}`);
          if (res.status === 429) await sleep(15_000 * (attempt + 1));
          continue;
        }
        let out = '', buf = '', finish = '';
        const dec = new TextDecoder();
        for await (const chunk of res.body) {
          buf += dec.decode(chunk, { stream: true });
          let i;
          while ((i = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
            if (!line.startsWith('data:') || line.includes('[DONE]')) continue;
            try { const c = JSON.parse(line.slice(5)).choices?.[0]; out += c?.delta?.content ?? ''; finish = c?.finish_reason || finish; } catch { /* keep-alive */ }
          }
        }
        if (!out.trim() || finish === 'length') { problems.push(`${r.id}:${finish || 'empty'}`); continue; }
        const u = (usage[r.spec] ??= { calls: 0, chars: 0 }); u.calls++; u.chars += out.length;
        return { text: out.replace(/<think>[\s\S]*?<\/think>/g, '').trim(), model: r.spec };
      } catch (e) { problems.push(`${r.id}:${e.name}`); }
    }
    if (ROLES[role].every(s => route(s).every(r => dead.has(r.id)))) break;
    await sleep(5_000 * (attempt + 1));
  }
  const msg = `${role}: no route answered (${problems.slice(-6).join(', ')})`;
  throw ROLES[role].every(s => route(s).every(r => dead.has(r.id))) ? new OutOfQuota(msg) : new Error(msg);
}

const stripFence = (s) => s.replace(/^```(?:markdown|md|json)?\s*\n/, '').replace(/\n```\s*$/, (m) => ((s.match(/^```/gm) || []).length % 2 ? m : '')).trim();
function parseJSON(text) {
  const s = stripFence(text);
  const a = s.indexOf('{'), b = s.lastIndexOf('}');
  return JSON.parse(s.slice(a, b + 1));
}
async function llmJSON(role, system, user, ok) {
  let last;
  for (let i = 0; i < 3; i++) {
    const r = await llm(role, system, user);
    try { const j = parseJSON(r.text); if (ok(j)) return j; last = 'wrong shape'; } catch (e) { last = e.message; }
  }
  throw new Error(`${role} did not return usable JSON: ${last}`);
}

// ---------------------------------------------------------------- shared prompt text
const FACTS = `Versions: Java 25, Spring Boot 4.2.0, Spring Framework 7.1, Hibernate ORM 7.4, Spring Data JPA, Spring Security 7,
Spring Cloud 2026.0.0, Spring AI 2.1.0 (import org.springframework.ai:spring-ai-bom; starters spring-ai-starter-model-openai and -ollama; the vector store advisor artifact is spring-ai-vector-store-advisor), Spring Batch 6.1, Jakarta EE 11 (jakarta.* only), Jackson 3 (packages tools.jackson.*, annotations stay com.fasterxml.jackson.annotation).
Verified facts for these versions:
- Starters: spring-boot-starter-webmvc (not -web), spring-boot-starter-restclient, spring-boot-starter-data-jpa;
  test starters spring-boot-starter-webmvc-test, spring-boot-starter-data-jpa-test.
- Tests: @MockitoBean from org.springframework.test.context.bean.override.mockito (never @MockBean);
  org.springframework.boot.webmvc.test.autoconfigure.{WebMvcTest,AutoConfigureMockMvc};
  org.springframework.boot.data.jpa.test.autoconfigure.DataJpaTest; MockMvcTester for MVC assertions.
- Security: SecurityFilterChain bean with http.authorizeHttpRequests(...); WebSecurityConfigurerAdapter does not exist.
- RestClient is preferred over RestTemplate. Framework 7 has org.springframework.resilience.annotation.Retryable with @EnableResilientMethods.
- Eureka: lease renewal 30s, expiry 90s but effective expiry is about twice that; self-preservation on by default;
  starters spring-cloud-starter-netflix-eureka-server and -client; YAML key is defaultZone (camel case).
- Hibernate 7.4: a paged collection fetch join can silently return all rows if the same JPQL ran unpaged first;
  recommend paging ids first, or batch fetching.`;

const SPEC = `FORMAT (strict):
- First line "# <exact lesson title>".
- 4 to 6 short opening paragraphs telling a concrete before/after story, ending with one **bold one-sentence definition**.
- 4 to 6 "##" sections, with "###" subsections where useful. Usual arc: the problem, the core idea, how it works
  internally, code, production concerns and pitfalls, then "## What <Topic> Is NOT" with 3 "###" items,
  and last "## Putting It All Together".
- At least 3 diagrams as \`\`\`mermaid blocks, in different sections, each followed by one sentence explaining it.
  Allowed types: flowchart, sequenceDiagram, classDiagram, stateDiagram-v2. Every flowchart node label in double quotes,
  for example A["Client (browser)"]. No style, classDef, click or HTML in diagrams. Do not use "end" as a node id.
- At most two tables and short bullet lists. No blockquotes, no emoji, no raw HTML, no images, no quiz.
- 1500 to 2300 words including code.
Code: complete, compilable Java 25 with all imports and a "package com.example.<area>;" line in every \`\`\`java block that
declares a type. Every type one block uses must be a JDK or library type or be declared in another block of this lesson.
When you show two versions of a class, give them different class names. application.yml for config. Constructor injection.
Voice: senior engineer to a capable developer. Plain words, "you", specific examples.
Banned words: delve, leverage, robust, seamless, "in today's", game changer.
Never invent APIs, properties, statistics or benchmarks. If you are not certain, leave it out.`;

// ---------------------------------------------------------------- checks
const JAVA_BLOCK = /^```java\n([\s\S]*?)^```/gm;
const prose = (md) => md.replace(/^```[\s\S]*?^```/gm, '');
function formatProblems(md, title) {
  const p = [], text = prose(md), words = md.split(/\s+/).length;
  if (!md.startsWith(`# ${title}\n`)) p.push(`first line must be "# ${title}"`);
  if (words < 1400 || words > 3200) p.push(`${words} words; need 1500 to 2300`);
  const h2 = (text.match(/^## /gm) || []).length;
  if (h2 < 4 || h2 > 7) p.push(`${h2} "##" sections; need 4 to 6`);
  const diagrams = [...md.matchAll(/^```mermaid\n([\s\S]*?)^```/gm)].map(m => m[1].trim());
  if (diagrams.length < 3) p.push(`${diagrams.length} mermaid diagrams; need at least 3`);
  if (diagrams.some(d => !/^(flowchart|graph|sequenceDiagram|classDiagram|stateDiagram-v2)\b/.test(d))) p.push('unsupported mermaid diagram type');
  if ((md.match(/^```/gm) || []).length % 2) p.push('unclosed code fence');
  if (/\bimport\s+javax\.(persistence|validation|servlet|annotation|transaction)/.test(md)) p.push('uses javax.* instead of jakarta.*');
  const banned = text.match(/\b(delve|leverag\w*|robust\w*|seamless\w*|game.changer)\b|in today's/i);
  if (banned) p.push(`banned word "${banned[0]}"`);
  if (/<\/?(script|img|iframe|div|span|br|a|p)\b[^>]*>/i.test(text.replace(/`[^`\n]*`/g, ''))) p.push('raw HTML outside code');
  return p;
}

// Compiles every complete Java type in the lesson against the real libraries.
const run = (cmd, a, opts) => new Promise(res => execFile(cmd, a, { maxBuffer: 1 << 26, ...opts }, (err, out, errOut) => res({ ok: !err, out: out + errOut })));
function javaFiles(md) {
  const files = new Map();
  for (const m of md.matchAll(JAVA_BLOCK)) {
    const src = m[1];
    const pkg = src.match(/^package ([\w.]+);/m)?.[1];
    const types = [...src.matchAll(/^(public\s+)?(?:(?:abstract|final|sealed|non-sealed)\s+)*(?:class|record|interface|enum|@interface)\s+(\w+)/gm)];
    if (!pkg || !types.length) continue;
    const name = (types.find(t => t[1]) || types[0])[2];
    const kind = /import (static )?org\.(junit|assertj|mockito|testcontainers)|@SpringBootTest/.test(src) ? 'test' : 'main';
    const file = `src/${kind}/java/${pkg.replaceAll('.', '/')}/${name}.java`;
    if (!files.has(file)) files.set(file, src);
  }
  return files;
}
async function compileProblems(md) {
  const files = javaFiles(md);
  if (!files.size) return [];
  const dir = path.join(tmpdir(), `lesson-${process.pid}-${turn++}`);
  mkdirSync(dir, { recursive: true });
  cpSync(path.join(ROOT, 'tools/compile-pom.xml'), path.join(dir, 'pom.xml'));
  for (const [f, src] of files) { mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); writeFileSync(path.join(dir, f), src); }
  const r = await run('mvn', ['-B', '-q', '-o', 'test-compile'], { cwd: dir, env: { ...E, JAVA_HOME } });
  rmSync(dir, { recursive: true, force: true });
  if (r.ok) return [];
  const lines = r.out.split('\n').filter(l => /^\[ERROR\].*\.java/.test(l)).map(l => 'javac: ' + l.replace(/^\[ERROR\] .*?\/src\/(main|test)\/java\//, ''));
  return [...new Set(lines)].slice(0, 15).concat(lines.length ? [] : ['javac failed: ' + r.out.slice(0, 600)]);
}
const allProblems = async (md, title) => [...formatProblems(md, title), ...(await compileProblems(md))];

// ---------------------------------------------------------------- pictures
const esc = (s) => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
// Card and hero art is drawn here from labels only, so text can never overlap or leave the frame.
export function heroSVG({ kind, title, labels }) {
  const L = (labels || []).map(l => String(l).slice(0, 22)).filter(Boolean).slice(0, 4);
  const fill = ['#38bdf8', '#0ea5e9', '#0369a1', '#38bdf8'];
  const box = (x, y, w, h, text, i) => `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="5" fill="${fill[i % 4]}"/>` +
    `<text x="${x + w / 2}" y="${y + h / 2}" dominant-baseline="central" text-anchor="middle" fill="${i % 4 === 2 ? '#fff' : '#04121c'}" font-size="${Math.min(11, (w - 6) / (text.length * 0.62)).toFixed(1)}">${esc(text)}</text>`;
  let body = '';
  if (kind === 'stack') L.forEach((l, i) => { body += box(50, 34 + i * 29, 180, 23, l, i); });
  else if (kind === 'hub' && L.length > 2) {
    const spots = [[18, 36], [182, 36], [100, 122]];
    body = L.slice(1).map((_, i) => `<line x1="140" y1="82" x2="${spots[i][0] + 40}" y2="${spots[i][1] + 13}" stroke="#38bdf8" stroke-dasharray="4 3"/>`).join('') +
      box(95, 68, 90, 30, L[0], 0) + L.slice(1).map((l, i) => box(spots[i][0], spots[i][1], 80, 26, l, i + 1)).join('');
  } else {
    const n = L.length, gap = 14, w = (252 - gap * (n - 1)) / n;
    L.forEach((l, i) => {
      const x = 14 + i * (w + gap);
      body += box(x, 67, w, 34, l, i);
      if (i < n - 1) body += `<path d="M${x + w + 3} 80l8 4-8 4z" fill="#38bdf8"/>`;
    });
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 280 160" font-family="ui-monospace,Menlo,monospace">` +
    `<rect width="280" height="160" fill="#0b0b0b"/><text x="140" y="20" text-anchor="middle" fill="#38bdf8" font-size="11">${esc(String(title).slice(0, 34))}</text>${body}</svg>\n`;
}

// ---------------------------------------------------------------- stages
const coverage = has('tools/coverage.json') ? readJSON('tools/coverage.json') : {};
const mustAsk = (key) => (coverage[key] ? `\nInclude questions on these points: ${coverage[key].join('; ')}.` : '');
function context(course, lesson) {
  const outline = course.chapters.filter(c => c.number).map(c => `${c.number}. ${c.title}: ${c.lessons.map(l => l.title).join('; ')}`).join('\n');
  const must = coverage[`${course.slug}/${lesson.slug}`];
  const extra = must ? `\nStudents also expect these points. Cover each accurately for current versions and correct common misconceptions:\n- ${must.join('\n- ')}` : '';
  return `Course: ${course.title}\nChapter: ${lesson.chapter.title}\nLesson: ${lesson.title} (${lesson.difficulty})\nFull course outline (do not cover other lessons in depth):\n${outline}${extra}`;
}

async function writeLesson(course, lesson, existing) {
  const notes = [];
  let md = existing;
  if (!md) {
    const brief = await llm('solver', `You are the learner on a writing team. Study the topic and hand the writer a precise brief.\n${FACTS}`,
      `${context(course, lesson)}\n\nGive: the key ideas in teaching order; how it works internally; a code example plan with class names; real production pitfalls; what interviewers ask. Under 700 words. Leave out anything you are unsure of.`, 6000);
    const draft = await llm('writer', `You write lessons for a Java backend course. All text is your own.\n${FACTS}\n\n${SPEC}`,
      `${context(course, lesson)}\n\nResearch brief from the learner:\n${brief.text}\n\nWrite the lesson. Output only the Markdown.`);
    md = stripFence(draft.text); notes.push(`writer ${draft.model}`);
  }
  let problems = await allProblems(md, lesson.title);
  for (let round = 1; round <= 3; round++) {
    const rev = await llm('reviewer', `You are the reviewer. Assume the draft has mistakes: wrong APIs, wrong defaults, wrong behaviour claims, code that does not compile, weak explanations, filler. Fix them all. Keep what is correct and keep the structure.\n${FACTS}\n\n${SPEC}`,
      `${context(course, lesson)}\n\nAutomated check results that MUST be fixed:\n${problems.join('\n') || '(none)'}\n\nDRAFT:\n${md}\n\nOutput only the complete corrected Markdown lesson.`);
    const fixed = stripFence(rev.text);
    notes.push(`review${round} ${rev.model}`);
    if (fixed.length < md.length * 0.7) continue; // truncated or summarised answer
    const left = await allProblems(fixed, lesson.title);
    if (left.length <= problems.length) { md = fixed; problems = left; }
    if (!problems.length) break;
  }
  return { md: md.trim() + '\n', problems, notes };
}

async function addDiagrams(md) {
  const have = (md.match(/^```mermaid/gm) || []).length;
  if (have >= 3) return md;
  const heads = [...prose(md).matchAll(/^## (.+)$/gm)].map(m => m[1]);
  const j = await llmJSON('writer', 'You add explanatory diagrams to a lesson. Answer with JSON only.',
    `Add ${3 - have} mermaid diagrams to different sections of this lesson. Types: flowchart, sequenceDiagram, classDiagram, stateDiagram-v2. Quote every flowchart node label. No styling.\nSections: ${heads.join(' | ')}\n\n${md}\n\nJSON: {"diagrams":[{"section":"<exact section name>","mermaid":"flowchart LR\\n ...","sentence":"One sentence explaining it."}]}`,
    x => Array.isArray(x.diagrams) && x.diagrams.length);
  let out = md;
  for (const d of j.diagrams.slice(0, 3 - have)) {
    if (!heads.includes(d.section) || !/^(flowchart|graph|sequenceDiagram|classDiagram|stateDiagram-v2)\b/.test(d.mermaid.trim())) continue;
    const start = out.indexOf(`\n## ${d.section}\n`);
    let end = out.indexOf('\n## ', start + 4); if (end < 0) end = out.length;
    out = `${out.slice(0, end).trimEnd()}\n\n\`\`\`mermaid\n${d.mermaid.trim()}\n\`\`\`\n\n${d.sentence.trim()}\n${out.slice(end)}`;
  }
  return out;
}

const goodQ = (q) => q && q.q && Array.isArray(q.options) && q.options.length === 4 && new Set(q.options).size === 4 && [0, 1, 2, 3].includes(q.answer) && q.explanation;

// Spreads the right answer evenly over A to D.
export function balance(questions) {
  return questions.map((q, i) => {
    const target = [2, 0, 3, 1, 0, 2, 1, 3, 1, 2][i % 10];
    const options = [...q.options];
    [options[target], options[q.answer]] = [options[q.answer], options[target]];
    return { q: q.q, options, answer: target, explanation: q.explanation };
  });
}

async function quizFor(lesson, md, key) {
  const kept = [];
  // A question whose right option is clearly the longest gives itself away: use those only as a last resort.
  const tell = (q) => q.options[q.answer].length > 1.15 * Math.max(...q.options.filter((_, i) => i !== q.answer).map(o => o.length));
  for (let round = 0; round < 3 && kept.filter(q => !tell(q)).length < 10; round++) {
    const gen = await llmJSON('writer', 'You write hard but fair multiple choice interview questions. Answer with JSON only.',
      `From this lesson write 14 MCQs: concepts, code behaviour, find-the-bug and design scenarios, as asked in interviews. Answerable from the lesson. All 4 options similar in length; the right one must not stand out. "answer" is the 0-based index. Explanations must not refer to options by letter or number.${mustAsk(key)}\nSkip these already used: ${kept.map(k => k.q).join(' | ') || 'none'}\n\n${md}\n\nJSON: {"quiz":[{"q":"","options":["","","",""],"answer":0,"explanation":""}]}`,
      x => Array.isArray(x.quiz) && x.quiz.filter(goodQ).length >= 5);
    const cand = gen.quiz.filter(goodQ);
    const blind = await llmJSON('solver', 'Solve each question on your own using the lesson and your knowledge. Answer with JSON only.',
      `LESSON:\n${md}\n\nQUESTIONS:\n${cand.map((q, i) => `${i}. ${q.q}\n${q.options.map((o, k) => `  ${k}) ${o}`).join('\n')}`).join('\n')}\n\nFor each question give the single correct option index, or -1 if none or more than one is correct.\nJSON: {"answers":[..${cand.length} integers..]}`,
      x => Array.isArray(x.answers) && x.answers.length === cand.length);
    cand.forEach((q, i) => { if (blind.answers[i] === q.answer && !kept.some(k => k.q === q.q)) kept.push(q); });
  }
  if (kept.length < 8) throw new Error(`only ${kept.length} quiz questions survived blind solving`);
  return { title: `${lesson.title} Quiz`, questions: balance(kept.sort((a, b) => tell(a) - tell(b)).slice(0, 10)) };
}

async function interviewFor(lesson, md, key) {
  const shape = (x) => Array.isArray(x.questions) && x.questions.filter(q => q.q && q.answer).length >= 6;
  const draft = await llmJSON('writer', `You prepare candidates for Java backend interviews. Answer with JSON only.\n${FACTS}`,
    `Write the 8 interview questions most likely to be asked about "${lesson.title}", from basic to senior, including at least two scenario or troubleshooting questions. Each model answer: 70 to 170 words of Markdown, spoken style, concrete, a short code snippet only if it helps. Add the likely follow-up question.${mustAsk(key)}\n\nLESSON:\n${md}\n\nJSON: {"questions":[{"q":"","level":"Junior|Mid|Senior","answer":"","followUp":""}]}`, shape);
  const checked = await llmJSON('reviewer', `You are a strict Java interviewer fact-checking model answers. Answer with JSON only.\n${FACTS}`,
    `Correct every wrong or vague statement. Remove claims you cannot stand behind. Keep the same JSON shape and order.\n\n${JSON.stringify(draft)}`, shape);
  return { questions: checked.questions.filter(q => q.q && q.answer) };
}

async function heroFor(lesson, md) {
  const j = await llmJSON('writer', 'You describe a tiny diagram. Answer with JSON only.',
    `One tiny diagram of the main idea of "${lesson.title}". kind "flow" (steps left to right), "stack" (layers) or "hub" (one centre, up to 3 others). 3 or 4 labels, each at most 12 characters (22 for stack). title at most 4 words.\n\n${md.slice(0, 3000)}\n\nJSON: {"kind":"flow","title":"","labels":["","",""]}`,
    x => ['flow', 'stack', 'hub'].includes(x.kind) && Array.isArray(x.labels) && x.labels.length >= 2);
  return heroSVG(j);
}

// ---------------------------------------------------------------- driver
const courses = () => readJSON('courses/index.json').map(c => readJSON(`courses/${c.slug}/course.json`));
const statusFile = 'tools/status.json';
const status = has(statusFile) ? readJSON(statusFile) : {};
const saveStatus = () => write(statusFile, JSON.stringify(status, null, 1) + '\n');
function publish(course) {
  const dir = path.join(ROOT, 'courses', course, 'lessons');
  write(`courses/${course}/written.json`, JSON.stringify(readdirSync(dir).filter(f => f.endsWith('.md')).map(f => f.slice(0, -3)).sort()));
}

async function build(course, lesson) {
  const base = `courses/${course.slug}`, key = `${course.slug}/${lesson.slug}`;
  const mdPath = `${base}/lessons/${lesson.slug}.md`;
  const existing = has(mdPath) ? read(mdPath) : null;
  const trusted = status[key]?.trusted; // compile-checked and run by hand earlier
  let md = existing, problems = [], notes = status[key]?.notes ?? [];
  if (existing) md = await addDiagrams(existing);
  if (!trusted) ({ md, problems, notes } = await writeLesson(course, lesson, existing && md));
  if (!existing && (md.split(/\s+/).length < 1100 || !md.startsWith('# '))) throw new Error(`unusable draft: ${problems.join('; ')}`);
  const quizPath = `${base}/quizzes/${lesson.slug}.json`, thumbPath = `${base}/thumbs/${lesson.slug}.svg`;
  const quiz = has(quizPath) && existing && trusted ? null : await quizFor(lesson, md, key);
  const interview = await interviewFor(lesson, md, key);
  const hero = has(thumbPath) ? null : await heroFor(lesson, md);
  write(mdPath, md);
  if (quiz) write(quizPath, JSON.stringify(quiz, null, 1) + '\n');
  write(`${base}/interview/${lesson.slug}.json`, JSON.stringify(interview, null, 1) + '\n');
  if (hero) write(thumbPath, hero);
  status[key] = { ...status[key], state: problems.length ? 'needs-fix' : 'ok', problems, notes, coverage: coverage[key] && JSON.stringify(coverage[key]), at: new Date().toISOString() };
  saveStatus(); publish(course.slug);
  return problems;
}

function queue() {
  const only = typeof args.only === 'string' ? new Set(args.only.split(',')) : null;
  const perCourse = courses().map(c => c.chapters.filter(ch => ch.number).flatMap(ch => ch.lessons.map(l => [c, { ...l, chapter: ch }])));
  // Round robin, so every course fills from its first chapter.
  const all = [];
  for (let i = 0; perCourse.some(p => p[i]); i++) for (const p of perCourse) if (p[i]) all.push(p[i]);
  // A finished lesson is built again if its checklist changed since it was written.
  const stale = (key) => coverage[key] && !status[key]?.trusted && status[key]?.coverage !== JSON.stringify(coverage[key]);
  return all.filter(([c, l]) => only ? only.has(`${c.slug}/${l.slug}`) : !has(`courses/${c.slug}/interview/${l.slug}.json`) || stale(`${c.slug}/${l.slug}`))
    // Lessons with a checklist (the owner is studying those topics now) go first.
    .sort(([c, l], [d, m]) => !coverage[`${c.slug}/${l.slug}`] - !coverage[`${d.slug}/${m.slug}`])
    .slice(0, Number(args.limit) || Infinity);
}

async function main() {
  const todo = queue(), total = todo.length;
  console.log(`${total} lessons to build, concurrency ${Number(args.concurrency) || 3}`);
  let done = 0, failed = 0, stop = false;
  await Promise.all(Array.from({ length: Number(args.concurrency) || 3 }, async () => {
    while (todo.length && !stop) {
      const [c, l] = todo.shift();
      const started = Date.now(), key = `${c.slug}/${l.slug}`;
      try {
        const problems = await build(c, l);
        done++;
        console.log(`${problems.length ? 'WARN' : 'ok  '} ${key} (${Math.round((Date.now() - started) / 1000)}s) [${done + failed}/${total}]${problems.length ? ' :: ' + problems.slice(0, 2).join(' | ').slice(0, 200) : ''}`);
      } catch (e) {
        failed++;
        console.log(`FAIL ${key}: ${e.message.slice(0, 220)}`);
        if (e instanceof OutOfQuota) { stop = true; console.log('Out of quota. Run again later; finished lessons are kept.'); }
      }
    }
  }));
  console.log(`done ${done}, failed ${failed}, usage ${JSON.stringify(usage)}`);
}

// ---------------------------------------------------------------- audit (runs after generation)
// Replaces a quote only when it occurs exactly once, so a vague finding can never rewrite the wrong place.
export function applyEdits(text, edits) {
  let out = text, applied = 0;
  for (const e of edits) {
    if (typeof e.quote !== 'string' || typeof e.replacement !== 'string' || e.quote.length < 8 || out.split(e.quote).length !== 2) continue;
    out = out.replace(e.quote, () => e.replacement); applied++;
  }
  return { out, applied };
}

async function audit(course, lesson) {
  const base = `courses/${course.slug}`, key = `${course.slug}/${lesson.slug}`;
  const paths = { md: `${base}/lessons/${lesson.slug}.md`, quiz: `${base}/quizzes/${lesson.slug}.json`, iv: `${base}/interview/${lesson.slug}.json` };
  const trusted = status[key]?.trusted;
  let md = read(paths.md);
  const quiz = readJSON(paths.quiz), interview = readJSON(paths.iv);
  const before = await allProblems(md, lesson.title);

  const answers = interview.questions.map((q, i) => `Q${i + 1}. ${q.q}\n${q.answer}`).join('\n\n');
  const found = await llmJSON('auditor', `You audit finished course material for factual and code errors: wrong APIs, annotations, artifact ids, defaults, behaviour claims, output, or contradictions. Report only errors you are certain of. Style is not an error. An empty list is a good answer. Answer with JSON only.\n${FACTS}`,
    `${context(course, lesson)}\n\nLESSON:\n${md}\n\nINTERVIEW ANSWERS:\n${answers}\n\nJSON: {"findings":[{"target":"lesson|interview","quote":"exact text copied from above, long enough to be unique","problem":"what is wrong","replacement":"corrected text for the quote"}]}`,
    x => Array.isArray(x.findings));

  let edits = [];
  if (found.findings.length) {
    const judged = await llmJSON('corrector', `You are the corrector. Another model reported errors. Many reports are wrong, so check each one yourself and keep only real errors. Fix the replacement text if needed; keep each "quote" exactly as given. Answer with JSON only.\n${FACTS}`,
      `${context(course, lesson)}\n\nLESSON:\n${md}\n\nINTERVIEW ANSWERS:\n${answers}\n\nREPORTS:\n${JSON.stringify(found.findings)}\n\nJSON: {"edits":[{"target":"lesson|interview","quote":"","problem":"","replacement":""}]}`,
      x => Array.isArray(x.edits));
    const asked = new Set(found.findings.map(f => f.quote));
    edits = judged.edits.filter(e => asked.has(e.quote)); // the corrector may reject, not invent
  }

  let lessonFixed = 0;
  if (!trusted) {
    const r = applyEdits(md, edits.filter(e => e.target === 'lesson'));
    if (r.applied && (await allProblems(r.out, lesson.title)).length <= before.length) { md = r.out; lessonFixed = r.applied; }
  }
  let ivFixed = 0;
  for (const q of interview.questions) { const r = applyEdits(q.answer, edits.filter(e => e.target === 'interview')); q.answer = r.out; ivFixed += r.applied; }
  let left = await allProblems(md, lesson.title);
  if (left.length && !trusted) {
    const r = await writeLesson(course, lesson, md);
    if (r.problems.length < left.length) { md = r.md; left = r.problems; }
  }

  // Quiz: a key is replaced only when two other models agree it is wrong.
  const solve = async (role, qs) => (await llmJSON(role, 'Solve each question yourself. Answer with JSON only.',
    `LESSON:\n${md}\n\nQUESTIONS:\n${qs.map((q, i) => `${i}. ${q.q}\n${q.options.map((o, k) => `  ${k}) ${o}`).join('\n')}`).join('\n')}\n\nFor each give the single correct option index, or -1 if none or several are correct.\nJSON: {"answers":[..${qs.length} integers..]}`,
    x => Array.isArray(x.answers) && x.answers.length === qs.length)).answers;
  const first = await solve('auditor', quiz.questions);
  let suspect = quiz.questions.filter((q, i) => first[i] !== q.answer);
  if (suspect.length) { const second = await solve('corrector', suspect); suspect = suspect.filter((q, i) => second[i] !== q.answer); }
  let questions = quiz.questions;
  if (suspect.length) {
    const fresh = (await quizFor(lesson, md, key)).questions.filter(f => !quiz.questions.some(q => q.q === f.q));
    questions = balance(quiz.questions.map(q => (suspect.includes(q) && fresh.length ? fresh.shift() : q)));
  }

  const result = { reported: found.findings.length, confirmed: edits.length, lessonFixed, interviewFixed: ivFixed, quizReplaced: suspect.length, left };
  if (args.dry) return { ...result, edits };
  write(paths.md, md);
  write(paths.iv, JSON.stringify(interview, null, 1) + '\n');
  if (suspect.length) write(paths.quiz, JSON.stringify({ ...quiz, questions }, null, 1) + '\n');
  status[key] = { ...status[key], audit: result, state: left.length ? 'needs-fix' : 'ok' };
  saveStatus();
  const notes = [...edits.map(e => `- ${e.target}: ${e.problem}${e.target === 'lesson' && trusted ? ' (hand-run lesson, NOT changed)' : ''}`), ...left.map(l => `- still failing: ${l}`)];
  if (notes.length || suspect.length) appendFileSync(path.join(ROOT, 'tools/audit-report.md'), `\n## ${key}\n${notes.join('\n')}${suspect.length ? `\n- quiz: replaced ${suspect.length} question(s)` : ''}\n`);
  return result;
}

async function auditAll() {
  const only = typeof args.only === 'string' ? new Set(args.only.split(',')) : null;
  const todo = courses().flatMap(c => c.chapters.filter(ch => ch.number).flatMap(ch => ch.lessons.map(l => [c, { ...l, chapter: ch }])))
    .filter(([c, l]) => { const k = `${c.slug}/${l.slug}`; return has(`courses/${c.slug}/interview/${l.slug}.json`) && (only ? only.has(k) : !status[k]?.audit); });
  const total = todo.length; let done = 0, stop = false;
  console.log(`${total} lessons to audit`);
  await Promise.all(Array.from({ length: Number(args.concurrency) || 3 }, async () => {
    while (todo.length && !stop) {
      const [c, l] = todo.shift(), key = `${c.slug}/${l.slug}`;
      try {
        const r = await audit(c, l);
        console.log(`audited ${key} [${++done}/${total}] reported ${r.reported}, confirmed ${r.confirmed}, fixed ${r.lessonFixed}+${r.interviewFixed}, quiz ${r.quizReplaced}${r.left.length ? `, still failing ${r.left.length}` : ''}`);
        if (args.dry) console.log(JSON.stringify(r.edits, null, 1));
      } catch (e) {
        console.log(`FAIL ${key}: ${e.message.slice(0, 220)}`);
        if (e instanceof OutOfQuota) stop = true;
      }
    }
  }));
  console.log(`audit done ${done}/${total}, usage ${JSON.stringify(usage)}`);
}

function selfTest() {
  assert.deepEqual(applyEdits('alpha beta beta gamma-long', [{ quote: 'alpha beta', replacement: '$& x' }, { quote: 'beta', replacement: 'z' }]), { out: '$& x beta gamma-long', applied: 1 });
  const b = balance(Array.from({ length: 10 }, () => ({ q: 'q', options: ['right', 'b', 'c', 'd'], answer: 0, explanation: 'e' })));
  assert(b.every(q => q.options[q.answer] === 'right'));
  assert.deepEqual([0, 1, 2, 3].map(a => b.filter(q => q.answer === a).length), [2, 3, 3, 2]);
  assert.equal(javaFiles('```java\npackage a.b;\npublic record R(int x) {}\n```\n').keys().next().value, 'src/main/java/a/b/R.java');
  assert(formatProblems('# T\nshort', 'T').some(p => p.includes('words')));
  assert(!heroSVG({ kind: 'flow', title: '<x>', labels: ['a', 'b'] }).includes('<x>'));
  console.log('self-test ok');
}

if (args['self-test']) selfTest(); else if (args.audit) await auditAll(); else await main();
