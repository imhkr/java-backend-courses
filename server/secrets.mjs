// Prints, as JSON, only the settings the live site needs, for `wrangler secret bulk`. Never run it on its own:
//   node --env-file=.env secrets.mjs | npx wrangler secret bulk
const NEEDED = /^(SITE_PASSWORD|SITE_USERS|MONGODB_URI|COARENA_BASE_URL|COARENA_CHAT_MODEL|COARENA_API_KEY_\d+|TOKENHARBOR_BASE_URL|TOKENHARBOR_CHAT_MODEL|TOKENHARBOR_API_KEY|COURSE_EXPERIENTIAL_KEY)$/;

export const pick = (env) => Object.fromEntries(Object.entries(env).filter(([k, v]) => NEEDED.test(k) && v));

if (process.argv[1]?.endsWith('secrets.mjs')) {
  const out = pick(process.env);
  const missing = ['SITE_PASSWORD', 'MONGODB_URI'].filter(k => !out[k]);
  if (missing.length || out.SITE_PASSWORD.length < 16) {
    console.error(`Add to server/.env first: ${missing.join(', ') || 'a SITE_PASSWORD of at least 16 characters'}`);
    process.exit(1);
  }
  if (process.stdout.isTTY) { console.error('Pipe this into: npx wrangler secret bulk'); process.exit(1); }
  process.stdout.write(JSON.stringify(out));
}
