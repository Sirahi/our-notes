// Deploys to Cloudflare using only Node's built-in fetch (no wrangler, no npm).
//
//   $env:CLOUDFLARE_API_TOKEN = "<token>"     # PowerShell, this window only
//   node deploy.mjs                           # build + deploy; asks for Google settings the first time
//   node deploy.mjs --setup                   # re-enter Google client id/secret and allowed emails
//   node deploy.mjs --ci                      # GitHub Actions: never prompts; reads GOOGLE_CLIENT_ID,
//                                             # GOOGLE_CLIENT_SECRET and ALLOWED_EMAILS from the environment
//
// Optional environment overrides: CLOUDFLARE_ACCOUNT_ID, WORKER_NAME, D1_DATABASE_NAME.
//
// Creates (once) a D1 database, uploads dist/worker.js with the database and the real-time hub
// (a Durable Object) attached, turns on the free *.workers.dev address, and stores ids in deploy.config.json.
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { build } from './build.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const CONFIG_FILE = path.join(ROOT, 'deploy.config.json');
const API = 'https://api.cloudflare.com/client/v4';
const MIGRATION_TAG = 'v1';

const token = process.env.CLOUDFLARE_API_TOKEN;
if (!token) {
  console.error('Set CLOUDFLARE_API_TOKEN first. See README.md, "Deploy".');
  process.exit(1);
}
const CI = process.argv.includes('--ci');
const config = Object.assign(
  { workerName: 'our-notes', databaseName: 'our-notes' },
  fs.existsSync(CONFIG_FILE) ? JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')) : {}
);
if (process.env.CLOUDFLARE_ACCOUNT_ID) config.accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
if (process.env.WORKER_NAME) config.workerName = process.env.WORKER_NAME;
if (process.env.D1_DATABASE_NAME) config.databaseName = process.env.D1_DATABASE_NAME;
const saveConfig = () => { if (!CI) fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2) + '\n'); };

async function cf(method, urlPath, body) {
  const isForm = body instanceof FormData;
  const res = await fetch(API + urlPath, {
    method,
    headers: Object.assign({ authorization: 'Bearer ' + token }, body && !isForm ? { 'content-type': 'application/json' } : {}),
    body: body ? (isForm ? body : JSON.stringify(body)) : undefined,
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok || j.success === false) {
    const msg = (j.errors || []).map((e) => `${e.code}: ${e.message}`).join('; ') || res.statusText;
    throw new Error(`${method} ${urlPath} failed (${res.status}): ${msg}`);
  }
  return j.result;
}

async function ask(question) {
  if (CI) throw new Error('Setup is incomplete. Run "node deploy.mjs" once from your PC first (it asks for the Google settings).');
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const answer = await rl.question(question);
  rl.close();
  return answer.trim();
}

async function upload(acct, code, withMigration) {
  const metadata = {
    main_module: 'worker.js',
    compatibility_date: '2025-04-01',
    bindings: [
      { type: 'd1', name: 'DB', id: config.databaseId },
      { type: 'durable_object_namespace', name: 'HUB', class_name: 'Hub' },
    ],
    keep_bindings: ['secret_text'],
  };
  if (withMigration) metadata.migrations = { new_tag: MIGRATION_TAG, new_sqlite_classes: ['Hub'] };
  const form = new FormData();
  form.append('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }));
  form.append('worker.js', new Blob([code], { type: 'application/javascript+module' }), 'worker.js');
  await cf('PUT', `${acct}/workers/scripts/${config.workerName}`, form);
}

async function main() {
  // 1. Account
  if (!config.accountId) {
    const accounts = await cf('GET', '/accounts');
    if (!accounts.length) throw new Error('This token cannot see any Cloudflare account.');
    if (accounts.length > 1) {
      accounts.forEach((a, i) => console.log(`  ${i + 1}) ${a.name}`));
      config.accountId = accounts[Number(await ask('Which account? ')) - 1].id;
    } else {
      config.accountId = accounts[0].id;
    }
    saveConfig();
  }
  const acct = `/accounts/${config.accountId}`;

  // 2. Database
  if (!config.databaseId) {
    const existing = await cf('GET', `${acct}/d1/database?name=${encodeURIComponent(config.databaseName)}`);
    const found = (existing || []).find((d) => d.name === config.databaseName);
    const db = found || (await cf('POST', `${acct}/d1/database`, { name: config.databaseName }));
    config.databaseId = db.uuid;
    saveConfig();
    console.log(`${found ? 'Using' : 'Created'} D1 database "${config.databaseName}"`);
  }

  // 3. Worker code (+ the real-time hub; its one-time migration is only sent on the first deploy)
  const { outFile, version, appVersion } = build();
  const code = fs.readFileSync(outFile);
  let firstTime = config.migrationTag !== MIGRATION_TAG;
  try { // ask Cloudflare rather than trusting the local record (CI has none)
    const scripts = await cf('GET', `${acct}/workers/scripts`);
    const mine = (scripts || []).find((s) => s.id === config.workerName);
    if (!mine) firstTime = true;
    else if (typeof mine.migration_tag === 'string') firstTime = mine.migration_tag !== MIGRATION_TAG;
  } catch { /* fall back to the local record */ }
  try {
    await upload(acct, code, firstTime);
  } catch (e) {
    if (!/migration|durable object/i.test(e.message)) throw e;
    await upload(acct, code, !firstTime); // our record was out of date; try the other way
  }
  config.migrationTag = MIGRATION_TAG;
  saveConfig();
  console.log(`Uploaded Worker "${config.workerName}" (v${appVersion}, build ${version})`);

  // 4. Public address on workers.dev
  try {
    await cf('POST', `${acct}/workers/scripts/${config.workerName}/subdomain`, { enabled: true, previews_enabled: false });
  } catch (e) {
    console.warn('Could not enable the workers.dev address automatically:', e.message);
  }
  let appUrl = null;
  try {
    const sub = await cf('GET', `${acct}/workers/subdomain`);
    appUrl = `https://${config.workerName}.${sub.subdomain}.workers.dev`;
  } catch { /* shown below */ }

  // 5. Google sign-in + who may use the app (stored as encrypted Worker secrets)
  let have = new Set();
  try {
    have = new Set((await cf('GET', `${acct}/workers/scripts/${config.workerName}/secrets`) || []).map((s) => s.name));
  } catch { /* assume none */ }
  const setup = process.argv.includes('--setup');
  const putSecret = (name, text) =>
    cf('PUT', `${acct}/workers/scripts/${config.workerName}/secrets`, { name, text, type: 'secret_text' });
  const redirectUri = `${appUrl || 'https://<your-worker-url>'}/auth/google/callback`;

  if (CI) {
    // GitHub Actions: settings come from repository secrets and are re-applied on every deploy,
    // so GitHub is the one place to change them. Missing ones are reported, not fatal.
    const id = (process.env.GOOGLE_CLIENT_ID || '').trim();
    const secret = (process.env.GOOGLE_CLIENT_SECRET || '').trim();
    const emails = (process.env.ALLOWED_EMAILS || '').trim();
    if (id && secret) {
      await putSecret('GOOGLE_CLIENT_ID', id);
      await putSecret('GOOGLE_CLIENT_SECRET', secret);
      console.log('Applied Google sign-in settings.');
    } else if (id || secret) {
      throw new Error('Set both GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET, or neither.');
    } else if (!have.has('GOOGLE_CLIENT_ID') || !have.has('GOOGLE_CLIENT_SECRET')) {
      console.log('\nGoogle sign-in is not set up yet. Create the Google OAuth client with this redirect URI:');
      console.log(`\n   ${redirectUri}\n`);
      console.log('then add GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET as GitHub secrets and deploy again.');
    }
    if (emails) {
      await putSecret('ALLOWED_EMAILS', parseEmails(emails));
      console.log('Applied allowed emails.');
    } else if (!have.has('ALLOWED_EMAILS')) {
      console.log('ALLOWED_EMAILS is not set yet: add it as a GitHub secret and deploy again.');
    }
    console.log(appUrl ? `\nLive at: ${appUrl}` : '\nDeployed. Find the URL in the Cloudflare dashboard under Workers & Pages.');
    return;
  }

  if (setup || !have.has('GOOGLE_CLIENT_ID') || !have.has('GOOGLE_CLIENT_SECRET')) {
    console.log('\n--- Google sign-in ---');
    console.log('In Google Cloud Console create an OAuth client (type: Web application) with this');
    console.log('Authorized redirect URI:\n');
    console.log(`   ${redirectUri}\n`);
    console.log('(Full steps in README.md.) Then paste the values here. Leave empty to skip for now.');
    const id = await ask('Client ID: ');
    if (id) {
      const secret = await ask('Client secret: ');
      if (!secret) throw new Error('Client secret is required together with the client ID');
      await putSecret('GOOGLE_CLIENT_ID', id);
      await putSecret('GOOGLE_CLIENT_SECRET', secret);
      console.log('Saved Google settings.');
    } else {
      console.log('Skipped. Run "node deploy.mjs --setup" when you have them.');
    }
  }
  if (setup || !have.has('ALLOWED_EMAILS')) {
    console.log('\n--- Who can create notes ---');
    console.log('Gmail addresses, comma separated (e.g. you@gmail.com, partner@gmail.com).');
    console.log('Anyone you later invite to a note can also sign in, but only to see what you shared.');
    await putSecret('ALLOWED_EMAILS', parseEmails(await ask('Emails: ')));
    console.log('Saved.');
  }

  console.log(appUrl ? `\nLive at: ${appUrl}` : '\nDeployed. Find the URL in the Cloudflare dashboard under Workers & Pages.');
}

function parseEmails(text) {
  const list = text.split(/[,\s]+/).map((e) => e.trim().toLowerCase()).filter(Boolean);
  if (!list.length || list.some((e) => !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e))) throw new Error('ALLOWED_EMAILS: please enter valid email addresses, comma separated');
  return list.join(',');
}

main().catch((e) => {
  console.error('\nDeploy failed:', e.message);
  process.exit(1);
});
