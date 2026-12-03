// node diagram.test.mjs : checkers' complaints reach the drawer; a dead checker is not counted as approval.
import assert from 'node:assert/strict';
import { drawChecked, verdict, CHECKERS, DRAWER } from './diagram.js';
const block = (s) => '```mermaid\n' + s + '\n```';
assert.deepEqual(verdict('PASS'), []);
assert.deepEqual(verdict('FAIL\n- add the core idea'), ['add the core idea']);
assert.equal(verdict('I think it is fine'), null);
let drawn = 0, feedback = '';
const r = await drawChecked(async (model, m) => {
  if (model === DRAWER) { if (m.length > 2) feedback = m.at(-1).content; return block(`v${++drawn}`); }
  if (model === CHECKERS[1]) throw new Error('down');
  return m.at(-1).content.includes('v1') ? 'FAIL\ncore idea missing' : 'PASS';
}, 'x', '');
assert.deepEqual(r, { mermaid: 'v2', checkers: 1, problems: [] });
assert.match(feedback, /core idea missing/);
console.log('diagram check ok');
