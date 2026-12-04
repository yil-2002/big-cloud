// Writes each asset's content hash into public/index.html (`?v=`). `--check` only verifies.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';

const read = (name) => readFileSync(new URL(`../public/${name}`, import.meta.url));
const html = read('index.html').toString();
const updated = html.replace(/(style\.css|icons\.js|app\.js|cells\.js)\?v=\w+/g,
  (_, name) => `${name}?v=${createHash('sha256').update(read(name)).digest('hex').slice(0, 8)}`);

if (updated !== html) {
  if (process.argv.includes('--check')) {
    console.error('public/index.html has stale asset versions: run `npm run assets`');
    process.exit(1);
  }
  writeFileSync(new URL('../public/index.html', import.meta.url), updated);
  console.log('asset versions updated');
}
