// Rate limits, pagination, folder counters, search and origin rules.
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { after, before, test } from 'node:test';
import { startWorker } from './worker.js';

const BOT_TOKEN = '000000:synthetic-token-for-tests';
const HOOK = 'test-webhook-secret-0123456789abcdef';
let mf;
let db;

before(async () => {
  ({ mf, db } = await startWorker({ telegram: async () => ({ ok: true, result: {} }), webhookLimit: 3 }));
});
after(() => mf?.dispose());

function initData(id, age = 0) {
  const fields = { auth_date: String(Math.floor(Date.now() / 1000) - age), user: JSON.stringify({ id }) };
  const check = Object.entries(fields).map(([k, v]) => `${k}=${v}`).sort().join('\n');
  const secret = createHmac('sha256', 'WebAppData').update(BOT_TOKEN).digest();
  return new URLSearchParams({ ...fields, hash: createHmac('sha256', secret).update(check).digest('hex') }).toString();
}

async function send(route, { method = 'POST', headers = {}, body = {} } = {}) {
  const res = await mf.dispatchFetch(`https://w.test${route}`, {
    method, headers, body: method === 'GET' ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, headers: res.headers, data: text.startsWith('{') ? JSON.parse(text) : text };
}

const app = (name, id, body = {}, headers = {}) =>
  send(`/app/${name}`, { headers: { 'X-Telegram-Init-Data': initData(id), ...headers }, body });

// Sends until the limiter says stop; returns how many passed and the refusal.
async function exhaust(request, max) {
  for (let passed = 0; passed < max; passed++) {
    const res = await request();
    if (res.status === 429) return { passed, res };
  }
  return { passed: max, res: null };
}

async function seed(userId, count) {
  await db.prepare('INSERT OR IGNORE INTO users (telegram_id) VALUES (?)').bind(userId).run();
  const folder = await db.prepare("INSERT INTO folders (user_id, name) VALUES (?, 'Videolar') RETURNING id").bind(userId).first('id');
  const insert = db.prepare(
    `INSERT INTO files (user_id, folder_id, file_id, file_unique_id, name, media_type, created_at)
     VALUES (?, ?, 'F', ?, ?, 'video', ?)`,
  );
  // Several files share a timestamp, so the cursor has to break ties by id.
  await db.batch(Array.from({ length: count }, (_, i) => insert.bind(userId, folder, `u${i}`, `dars-${i}.mp4`, 1000 + Math.floor(i / 7))));
  return folder;
}

test('pages of 50 cover every file exactly once, also for search', async () => {
  const folder = await seed(1, 120);
  for (const filter of [{}, { folder_id: folder }, { q: 'dars' }]) {
    const seen = [];
    let cursor = null;
    let pages = 0;
    do {
      const { data } = await app(pages ? 'files' : 'library', 1, { ...filter, cursor });
      assert.ok(data.files.length <= 50);
      seen.push(...data.files.map((f) => f.id));
      cursor = data.next_cursor;
      pages++;
    } while (cursor);
    assert.deepEqual([pages, seen.length, new Set(seen).size], [3, 120, 120]);
  }
  assert.equal((await app('files', 1, { cursor: '1 OR 1=1' })).data.error, 'bad_cursor');
});

test('the page query uses the keyset index without sorting', async () => {
  const { results } = await db
    .prepare(`EXPLAIN QUERY PLAN SELECT f.id FROM files f LEFT JOIN folders d ON d.id = f.folder_id
              WHERE f.user_id = 1 AND (f.created_at, f.id) < (5, 5) ORDER BY f.created_at DESC, f.id DESC LIMIT 51`)
    .all();
  const plan = results.map((r) => r.detail).join(' | ');
  assert.match(plan, /idx_files_user_page/);
  assert.doesNotMatch(plan, /TEMP B-TREE/);
});

test('folder counters follow inserts, moves and deletes', async () => {
  const counts = async () => Object.fromEntries((await app('library', 1)).data.folders.map((f) => [f.name, f.file_count]));
  const made = (await app('createFolder', 1, { name: 'boshqa' })).data.folder;
  assert.deepEqual(await counts(), { boshqa: 0, Videolar: 120 });
  const file = (await app('files', 1)).data.files[0];
  await app('moveFile', 1, { file_id: file.id, folder_id: made.id });
  assert.deepEqual(await counts(), { boshqa: 1, Videolar: 119 });
  await db.prepare('DELETE FROM files WHERE id = ?').bind(file.id).run();
  assert.deepEqual(await counts(), { boshqa: 0, Videolar: 119 });
});

test('search length is 1 to 100 characters', async () => {
  assert.equal((await app('files', 1, { q: 'x'.repeat(101) })).data.error, 'bad_q');
  assert.equal((await app('files', 1, { q: 'x'.repeat(100) })).status, 200);
  assert.equal((await app('files', 1, { q: 'DARS-1.mp4' })).data.files.length, 1);
  const rest = await send('/files/search?user_id=1&q=%20%20', { method: 'GET', headers: { 'X-API-Key': 'test-api-key-0123456789abcdef' } });
  assert.equal(rest.data.error, 'missing_q');
});

test('init data older than 24 hours or from the future is refused', async () => {
  const run = (age) => send('/app/files', { headers: { 'X-Telegram-Init-Data': initData(1, age) } });
  assert.equal((await run(86400 - 60)).status, 200);
  assert.equal((await run(86400 + 60)).data.error, 'init_data_expired');
  assert.equal((await run(-3600)).data.error, 'init_data_expired');
});

test('only the Mini App origin may call /app, and headers are strict', async () => {
  assert.equal((await app('files', 1, {}, { Origin: 'https://evil.example' })).data.error, 'bad_origin');
  const ok = await app('files', 1, {}, { Origin: 'https://w.test' });
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get('access-control-allow-origin'), null);
  assert.equal(ok.headers.get('x-content-type-options'), 'nosniff');
  assert.match(ok.headers.get('strict-transport-security'), /max-age/);
});

test('/app allows 60 requests a minute per user, then 429 with Retry-After', async () => {
  const { passed, res } = await exhaust(() => app('files', 500), 130);
  assert.ok(passed === 60 && res, `passed ${passed}`);
  assert.ok(Number(res.headers.get('retry-after')) >= 1 && Number(res.headers.get('retry-after')) <= 60);
  assert.equal(res.data.error, 'rate_limited');
  assert.equal((await app('files', 501)).status, 200);
});

test('bad init data is limited per IP', async () => {
  const { passed, res } = await exhaust(() => send('/app/files', { headers: { 'X-Telegram-Init-Data': 'hash=00', 'CF-Connecting-IP': '203.0.113.9' } }), 130);
  assert.ok(passed >= 60 && res, `passed ${passed}`);
});

test('/dl allows 30 requests a minute', async () => {
  const { passed, res } = await exhaust(() => send('/dl/bad.ticket', { method: 'GET' }), 70);
  assert.ok(passed === 30 && res, `passed ${passed}`);
  assert.ok(Number(res.headers.get('retry-after')) >= 1);
});

test('webhook: a wrong secret is always 401; only real calls count', async () => {
  const hook = (secret) => send('/webhook', { headers: { 'X-Telegram-Bot-Api-Secret-Token': secret }, body: { update_id: 1 } });
  for (let i = 0; i < 10; i++) assert.equal((await hook('wrong'.repeat(8))).status, 401);
  const { passed, res } = await exhaust(() => hook(HOOK), 10);
  assert.ok(passed >= 3 && res, `passed ${passed}`);
  assert.equal(res.headers.get('retry-after'), '10');
});

test('wrangler.toml declares the agreed limits', () => {
  const toml = readFileSync(new URL('../wrangler.toml', import.meta.url), 'utf8');
  for (const [name, limit, period] of [['RL_APP', 60, 60], ['RL_DL', 30, 60], ['RL_WEBHOOK', 1000, 10]]) {
    assert.match(toml, new RegExp(`name = "${name}"\\nnamespace_id = "\\d+"\\nsimple = \\{ limit = ${limit}, period = ${period} \\}`));
  }
});
