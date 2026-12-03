// node board.test.mjs : the board accepts only known item types and fields.
import assert from 'node:assert/strict';
import { cleanBoard } from './api.js';
assert.equal(cleanBoard('x'), null);
assert.equal(cleanBoard(Array(601).fill({ type: 'rect' })), null);
const [a, b] = cleanBoard([{ type: 'rect', x: 1e9, y: 'n', color: 'url(x)', onload: 'x' }, { type: 'script' }, { type: 'pen', color: '#22c55e', pts: [1.4, 2.6] }]);
assert.deepEqual(a, { type: 'rect', color: '#e7e7e7', x: 20000, y: 0, w: 0, h: 0 });
assert.deepEqual(b.pts, [1, 3]);
console.log('board check ok');
