// One model draws the board diagram, two other models check it, and the drawer fixes what they report.
export const DRAWER = 'gpt-6-luna';
export const CHECKERS = ['gemini-3-8-flash', 'deepseek-v4-1-flash-1017'];
const ROUNDS = 2; // redraws after the first attempt

const drawer = (lessonMd) => [
  'You are an excellent teacher drawing one study diagram on a whiteboard for a Java backend student. A beginner must understand it in ten seconds without reading the source text.',
  'Step 1, silently: find the CORE IDEA of the request, the one thing the student must remember. It is usually the first sentence.',
  'The first (top) node states that core idea as a plain statement, keeping its key words, for example "A modern JDK has its own runtime". Never replace it with a question.',
  'Everything below follows from it. For options, label each arrow with a short phrase saying what you do or when you pick it.',
  'Leave out definitions, side remarks and reassurances: they are not boxes.',
  'At most 7 nodes, flowchart TD (sequenceDiagram only for a call sequence). Node labels in double quotes, at most 8 words, everyday words, real tool names such as jlink.',
  'Every arrow has a label of at most 5 words that does not repeat the box it points to. No dotted arrows.',
  'No ";" inside sequence diagram text. Be technically accurate and invent nothing.',
  'Reply with exactly one ```mermaid code block and nothing else.',
  `\n--- LESSON (for accuracy only) ---\n${lessonMd}`,
].join('\n');

const checker = [
  'You are a strict reviewer of a study diagram. You get the SOURCE text and a mermaid DIAGRAM. Judge only the diagram.',
  '1. CORE: the core idea of the source (usually its first sentence) must be stated clearly in the diagram itself, as a statement. A question or a vaguer paraphrase that loses the point fails.',
  '2. CLEAR: a beginner who has not read the source understands it in ten seconds, with one reading order and arrow labels that make sense.',
  '3. TRUE: nothing wrong or invented, and no arrow label that claims something the source does not say.',
  '4. LEAN: no definition, side remark or filler drawn as a box.',
  'Reply "PASS" alone if all four hold. Otherwise reply "FAIL" on the first line, then at most 3 short lines, each saying what to change. Do not draw.',
].join('\n');

export const extract = (text) => text.match(/```mermaid\s*([\s\S]*?)```/)?.[1].trim() ?? null;
export function verdict(text) {
  const t = text.trim().replace(/^[*#\s]+/, '');
  if (/^PASS\b/i.test(t)) return [];
  if (!/^FAIL\b/i.test(t)) return null; // not a verdict: do not count this reviewer
  const lines = t.split('\n').slice(1).map(l => l.replace(/^[-*\d.\s]+/, '').trim()).filter(Boolean).slice(0, 3);
  return lines.length ? lines : [t.slice(4).replace(/^[:\s-]+/, '').slice(0, 200) || 'unclear'];
}

/** ask(model, messages) -> text. Returns { mermaid, checkers, problems } or null when nothing was drawn. */
export async function drawChecked(ask, prompt, lessonMd) {
  const messages = [{ role: 'system', content: drawer(lessonMd) }, { role: 'user', content: `Draw: ${prompt}` }];
  let first = await ask(DRAWER, messages).catch(() => '');
  if (!extract(first)) first = await ask(null, messages); // drawer model down: any model
  let mermaid = extract(first);
  if (!mermaid) return null;

  for (let round = 0; ; round++) {
    const reviews = (await Promise.all(CHECKERS.map(model => ask(model, [
      { role: 'system', content: checker },
      { role: 'user', content: `SOURCE:\n${prompt}\n\nDIAGRAM:\n${mermaid}` },
    ]).then(verdict, () => null)))).filter(r => r !== null);
    const problems = [...new Set(reviews.flat())];
    if (!problems.length || round === ROUNDS) return { mermaid, checkers: reviews.length, problems };
    const next = extract(await ask(DRAWER, [...messages,
      { role: 'assistant', content: `\`\`\`mermaid\n${mermaid}\n\`\`\`` },
      { role: 'user', content: `Reviewers rejected it:\n- ${problems.join('\n- ')}\nRedraw the whole diagram with these fixed.` },
    ]).catch(() => ''));
    if (!next) return { mermaid, checkers: reviews.length, problems };
    mermaid = next;
  }
}
