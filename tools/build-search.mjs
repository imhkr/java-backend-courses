// Writes courses/search-index.json: every lesson split into sections of plain text, for the site's full-text search.
// Run by server/build.mjs (deploy) and by the local server at start. Diagrams are left out; code is kept.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const read = (p) => readFileSync(root + p, 'utf8');

const plain = (s) => s
  .replace(/^```.*$/gm, ' ')                      // fence lines; the code inside stays searchable
  .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')          // images
  .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')        // links keep their text
  .replace(/<[^>]+>/g, ' ')
  .replace(/[`*_>|#]/g, ' ')
  .replace(/\s+/g, ' ')
  .trim();

export function buildSearchIndex() {
  const lessons = [];
  for (const { slug } of JSON.parse(read('courses/index.json'))) {
    const course = JSON.parse(read(`courses/${slug}/course.json`));
    for (const ch of course.chapters) for (const l of ch.lessons) {
      const file = `courses/${slug}/lessons/${l.slug}.md`;
      if (!existsSync(root + file)) continue;
      const md = read(file).replace(/^```mermaid\n[\s\S]*?^```[ \t]*$/gm, '');
      const sections = [];
      let head = l.title, body = [];
      const flush = () => { const t = plain(body.join('\n')); if (t) sections.push([head, t]); };
      for (const line of md.split('\n')) {
        const h = line.match(/^#{1,4}\s+(.*)/);
        if (h && !/^#\s/.test(line)) { flush(); head = plain(h[1]); body = []; } else if (!/^#\s/.test(line)) body.push(line);
      }
      flush();
      lessons.push({ c: slug, l: l.slug, t: l.title, ch: ch.title, s: sections });
    }
  }
  writeFileSync(root + 'courses/search-index.json', JSON.stringify(lessons));
  return lessons.length;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) console.log('search index:', buildSearchIndex(), 'lessons');
