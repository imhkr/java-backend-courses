// Highlight and AI chat storage: MongoDB when MONGODB_URI is set, otherwise local JSON files (server/data/).
import { mongoStore } from './mongo-store.js';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Saved data is only ever removed by the reader: no size cap, and a damaged file is never overwritten.
async function jsonFile(name) {
  const file = path.join(path.dirname(fileURLToPath(import.meta.url)), 'data', name);
  await mkdir(path.dirname(file), { recursive: true });
  let writing = Promise.resolve();
  // write beside the file, then swap it in, so a crash mid-write leaves the old copy whole
  const write = async () => { await writeFile(`${file}.tmp`, JSON.stringify(db.rows, null, 1)); await rename(`${file}.tmp`, file); };
  const db = { rows: [], save: () => (writing = writing.catch(() => {}).then(write)) };
  try { db.rows = JSON.parse(await readFile(file, 'utf8')); }
  catch (e) { if (e.code !== 'ENOENT') throw new Error(`Cannot read ${file}, so the server will not start and overwrite it: ${e.message}`); }
  return db;
}

export async function createStore() {
  if (process.env.MONGODB_URI) return mongoStore(process.env.MONGODB_URI, process.env.MONGODB_DB || 'javabackend');

  const hl = await jsonFile('highlights.json'), chat = await jsonFile('chats.json'), prog = await jsonFile('progress.json'), draw = await jsonFile('boards.json');
  const match = (r, f) => Object.entries(f).every(([k, v]) => r[k] === v);
  return {
    kind: 'local file',
    list: async (f) => hl.rows.filter(r => match(r, f)).sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
    insert: async (d) => { const r = { id: randomUUID(), ...d }; hl.rows.push(r); await hl.save(); return r; },
    update: async (id, user, set) => { const r = hl.rows.find(x => x.id === id && x.user === user); if (r) { Object.assign(r, set); await hl.save(); } return !!r; },
    remove: async (id, user) => { const n = hl.rows.length; hl.rows = hl.rows.filter(x => !(x.id === id && x.user === user)); await hl.save(); return hl.rows.length < n; },
    getChat: async (key) => chat.rows.find(r => match(r, key))?.messages ?? [],
    appendChat: async (key, messages) => {
      let row = chat.rows.find(r => match(r, key));
      if (!row) chat.rows.push(row = { ...key, messages: [] });
      row.messages.push(...messages);
      row.updatedAt = new Date().toISOString();
      await chat.save();
    },
    clearChat: async (key) => { chat.rows = chat.rows.filter(r => !match(r, key)); await chat.save(); },
    removeMessage: async (key, index, same) => {
      const row = chat.rows.find(r => match(r, key));
      if (!row?.messages[index] || !same(row.messages[index])) return false;
      row.messages.splice(index, 1);
      row.updatedAt = new Date().toISOString();
      await chat.save();
      return true;
    },
    getBoard: async (key) => { const r = draw.rows.find(x => match(x, key)); return { items: r?.items ?? [], v: r?.v ?? 0 }; },
    saveBoard: async (key, items, v) => {
      let row = draw.rows.find(r => match(r, key));
      if ((row?.v ?? 0) !== v) return false;
      if (!row) draw.rows.push(row = { ...key });
      Object.assign(row, { items, v: v + 1, updatedAt: new Date().toISOString() });
      await draw.save();
      return true;
    },
    clearBoard: async (key) => { draw.rows = draw.rows.filter(r => !match(r, key)); await draw.save(); },
    listProgress: async (user) => prog.rows.filter(r => r.user === user).map(({ user: _u, updatedAt: _t, ...r }) => r),
    putProgress: async (key, data) => {
      let row = prog.rows.find(r => match(r, key));
      if (!row) prog.rows.push(row = { ...key });
      Object.assign(row, { data, updatedAt: new Date().toISOString() });
      await prog.save();
    },
  };
}
