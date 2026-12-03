// Highlights, chats and progress in MongoDB. Used by the local server and by Cloudflare.
import { MongoClient, ObjectId } from 'mongodb';

export async function mongoStore(uri, dbName = 'javabackend', options = {}) {
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 8000, ...options });
  await client.connect();
  const db = client.db(dbName);
  const col = db.collection('highlights'), chats = db.collection('chats');
  await col.createIndex({ user: 1, course: 1, lesson: 1, createdAt: -1 });
  await chats.createIndex({ user: 1, course: 1, lesson: 1 }, { unique: true });
  const progress = db.collection('progress');
  await progress.createIndex({ user: 1, kind: 1, course: 1, lesson: 1, item: 1 }, { unique: true });
  const boards = db.collection('boards');
  await boards.createIndex({ user: 1, course: 1, lesson: 1 }, { unique: true });
  const oid = (id) => (ObjectId.isValid(id) ? new ObjectId(id) : null);
  const out = ({ _id, ...d }) => ({ id: String(_id), ...d });
  return {
    kind: 'mongodb',
    list: async (f) => (await col.find(f).sort({ createdAt: -1 }).limit(1000).toArray()).map(out),
    insert: async (d) => { const r = await col.insertOne({ ...d }); return { id: String(r.insertedId), ...d }; },
    update: async (id, user, set) => { const o = oid(id); return !!o && (await col.updateOne({ _id: o, user }, { $set: set })).matchedCount > 0; },
    remove: async (id, user) => { const o = oid(id); return !!o && (await col.deleteOne({ _id: o, user })).deletedCount > 0; },
    getChat: async (key) => (await chats.findOne(key))?.messages ?? [],
    appendChat: async (key, messages) => { await chats.updateOne(key, { $push: { messages: { $each: messages } }, $set: { updatedAt: new Date().toISOString() } }, { upsert: true }); },
    clearChat: async (key) => { await chats.deleteOne(key); },
    removeMessage: async (key, index, same) => {
      const doc = await chats.findOne(key);
      if (!doc?.messages?.[index] || !same(doc.messages[index])) return false;
      doc.messages.splice(index, 1);
      await chats.updateOne({ _id: doc._id }, { $set: { messages: doc.messages, updatedAt: new Date().toISOString() } });
      return true;
    },
    listProgress: async (user) => progress.find({ user }, { projection: { _id: 0, user: 0, updatedAt: 0 } }).toArray(),
    putProgress: async (key, data) => { await progress.updateOne(key, { $set: { data, updatedAt: new Date().toISOString() } }, { upsert: true }); },
    getBoard: async (key) => { const d = await boards.findOne(key); return { items: d?.items ?? [], v: d?.v ?? 0 }; },
    saveBoard: async (key, items, v) => {
      if (v === 0) {
        try { await boards.insertOne({ ...key, items, v: 1, updatedAt: new Date().toISOString() }); return true; }
        catch (e) { if (e.code === 11000) return false; throw e; }
      }
      return (await boards.updateOne({ ...key, v }, { $set: { items, v: v + 1, updatedAt: new Date().toISOString() } })).matchedCount > 0;
    },
    clearBoard: async (key) => { await boards.deleteOne(key); },
    close: () => client.close(),
  };
}
