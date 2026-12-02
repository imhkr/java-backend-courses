// Friend accounts for the live site. Run from server/, then run ./deploy.sh.
//   node --env-file=.env user.mjs add <name>      new password, copied to the clipboard
//   node --env-file=.env user.mjs remove <name>
//   node --env-file=.env user.mjs list
// A friend sees the lessons and only their own chats, highlights and progress. Removing keeps their data.
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';

const [action, raw] = process.argv.slice(2);
const name = (raw ?? '').toLowerCase();
const file = new URL('.env', import.meta.url);
const env = readFileSync(file, 'utf8');
const users = new Map((env.match(/^SITE_USERS=(.*)$/m)?.[1] ?? '').split(',').filter(e => e.includes(':')).map(e => e.split(':')));
const fail = (m) => { console.error(m); process.exit(1); };

if (action === 'list') { console.log([...users.keys()].join('\n') || '(no friend accounts)'); process.exit(0); }
if (!['add', 'remove'].includes(action) || !/^[a-z0-9-]{2,30}$/.test(name)) fail('usage: user.mjs add|remove <name>  (a-z, 0-9, -)  |  list');
if (action === 'add') {
  if (['owner', 'me', 'admin'].includes(name)) fail(`"${name}" is reserved for you`);
  const password = randomBytes(18).toString('base64url');
  users.set(name, password);
  try { execFileSync('pbcopy', { input: password }); console.log(`${name} added. Password copied to the clipboard.`); }
  catch { console.log(`${name} added. The password is in .env under SITE_USERS.`); }
} else {
  if (!users.delete(name)) fail(`no account called ${name}`);
  console.log(`${name} removed.`);
}
const line = `SITE_USERS=${[...users].map(([u, p]) => `${u}:${p}`).join(',') || '-'}`; // "-" so a deploy also clears the live list
writeFileSync(file, /^SITE_USERS=.*$/m.test(env) ? env.replace(/^SITE_USERS=.*$/m, line) : `${env.replace(/\n*$/, '')}\n${line}\n`);
console.log('Now run ./deploy.sh to apply it to the live site.');
