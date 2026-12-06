// Bundles src/worker.js + src/public/* into a single dist/worker.js. No dependencies.
// Usage: node build.mjs
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
};
const BINARY = new Set(['.png']);
const MARKER = '/*__ASSETS__*/ {}';

// The app version shown in the footer: the newest released heading in CHANGELOG.md, e.g. "## [1.0.1] - ...".
export function appVersion() {
  const m = fs.readFileSync(path.join(ROOT, 'CHANGELOG.md'), 'utf8').match(/^## \[(\d+\.\d+\.\d+)\]/m);
  if (!m) throw new Error('No released version heading found in CHANGELOG.md');
  return m[1];
}

export function build() {
  const pub = path.join(ROOT, 'src', 'public');
  const files = fs.readdirSync(pub).filter((f) => fs.statSync(path.join(pub, f)).isFile()).sort();
  const appVer = appVersion();
  const hash = crypto.createHash('sha256').update(appVer);
  const raw = files.map((f) => {
    const buf = fs.readFileSync(path.join(pub, f));
    hash.update(f).update(buf);
    return [f, buf];
  });
  const version = hash.digest('hex').slice(0, 12);

  const assets = {};
  for (const [f, buf] of raw) {
    const ext = path.extname(f).toLowerCase();
    if (!TYPES[ext]) throw new Error(`Unknown file type: ${f}`);
    assets['/' + f] = BINARY.has(ext)
      ? { type: TYPES[ext], b64: true, body: buf.toString('base64') }
      : { type: TYPES[ext], body: buf.toString('utf8').replaceAll('__APP_VERSION__', appVer).replaceAll('__VERSION__', version) };
  }

  const src = fs.readFileSync(path.join(ROOT, 'src', 'worker.js'), 'utf8');
  if (src.split(MARKER).length !== 2) throw new Error('ASSETS marker not found exactly once in src/worker.js');
  const out = src.replace(MARKER, () => JSON.stringify(assets));
  const outFile = path.join(ROOT, 'dist', 'worker.js');
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, out);
  return { outFile, version, appVersion: appVer, bytes: Buffer.byteLength(out) };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const r = build();
  console.log(`Built ${path.relative(ROOT, r.outFile)} (${(r.bytes / 1024).toFixed(1)} KB, v${r.appVersion}, build ${r.version})`);
}
