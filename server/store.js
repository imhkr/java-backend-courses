// Highlight storage: MongoDB when MONGODB_URI is set, otherwise a local JSON file (server/data/).
import { MongoClient, ObjectId } from 'mongodb';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export async function createStore() {
  const uri = process.env.MONGODB_URI;
  if (uri) {
    const client = new MongoClient(uri, { serverSelectionTimeoutMS: 8000 });
    await client.connect();
    const col = client.db(process.env.MONGODB_DB || 'javabackend').collection('highlights');
    await col.createIndex({ user: 1, course: 1, lesson: 1, createdAt: -1 });
    const oid = (id) => (ObjectId.isValid(id) ? new ObjectId(id) : null);
    const out = ({ _id, ...d }) => ({ id: String(_id), ...d });
    return {
      kind: 'mongodb',
      list: async (f) => (await col.find(f).sort({ createdAt: -1 }).limit(1000).toArray()).map(out),
      insert: async (d) => { const r = await col.insertOne({ ...d }); return { id: String(r.insertedId), ...d }; },
      update: async (id, user, set) => { const o = oid(id); return !!o && (await col.updateOne({ _id: o, user }, { $set: set })).matchedCount > 0; },
      remove: async (id, user) => { const o = oid(id); return !!o && (await col.deleteOne({ _id: o, user })).deletedCount > 0; },
    };
  }

  const file = path.join(path.dirname(fileURLToPath(import.meta.url)), 'data', 'highlights.json');
  await mkdir(path.dirname(file), { recursive: true });
  let rows = [];
  try { rows = JSON.parse(await readFile(file, 'utf8')); } catch { /* first run */ }
  let writing = Promise.resolve();
  const save = () => (writing = writing.then(() => writeFile(file, JSON.stringify(rows, null, 1))));
  const match = (r, f) => Object.entries(f).every(([k, v]) => r[k] === v);
  return {
    kind: 'local file',
    list: async (f) => rows.filter(r => match(r, f)).sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
    insert: async (d) => { const r = { id: randomUUID(), ...d }; rows.push(r); await save(); return r; },
    update: async (id, user, set) => { const r = rows.find(x => x.id === id && x.user === user); if (r) { Object.assign(r, set); await save(); } return !!r; },
    remove: async (id, user) => { const n = rows.length; rows = rows.filter(x => !(x.id === id && x.user === user)); await save(); return rows.length < n; },
  };
}
