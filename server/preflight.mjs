// Before an upload: every lesson file is listed and has a readable quiz and interview. Prints what is missing.
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const read = (p) => JSON.parse(readFileSync(root + p, 'utf8'));
const problems = [];
let written = 0, planned = 0;
for (const c of read('courses/index.json')) {
  const base = `courses/${c.slug}`;
  const files = readdirSync(`${root}${base}/lessons`).filter(f => f.endsWith('.md')).map(f => f.slice(0, -3));
  const listed = new Set(read(`${base}/written.json`));
  planned += read(`${base}/course.json`).chapters.flatMap(ch => ch.lessons).filter(l => !l.special).length;
  for (const slug of files) {
    written++;
    if (!listed.has(slug)) problems.push(`${c.slug}/${slug}: not in written.json`);
    for (const kind of ['quizzes', 'interview']) {
      try { read(`${base}/${kind}/${slug}.json`); } catch { problems.push(`${c.slug}/${slug}: bad or missing ${kind}`); }
    }
  }
}
console.log(`lessons written ${written} of about ${planned}${written < planned ? ' (the rest show "not written yet")' : ''}`);
if (problems.length) {
  console.error(`${problems.length} problem(s):\n${problems.slice(0, 20).join('\n')}`);
  process.exit(1);
}
