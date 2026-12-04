// First screen, thumbnails, tabs, Telegram caching and asset versions.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';
import { Response } from 'miniflare';
import { startWorker } from './worker.js';

const BOT_TOKEN = '000000:synthetic-token-for-tests';
let mf;
const outbound = [];

before(async () => {
  ({ mf } = await startWorker({
    async outbound(request) {
      const url = new URL(request.url);
      outbound.push(url.pathname.includes('getFile') ? 'getFile' : 'file');
      if (url.pathname.includes('getFile')) {
        return new Response(JSON.stringify({ ok: true, result: { file_path: `x/${url.searchParams.get('file_id')}` } }));
      }
      return new Response('bytes', { headers: { 'Content-Length': '5' } });
    },
  }));
  const files = [
    { file_unique_id: 'a', file_id: 'VIDEO', name: 'a.mp4', media_type: 'video', mime_type: 'video/mp4', size_bytes: 9, thumb_file_id: 'THUMB' },
    { file_unique_id: 'b', file_id: 'PHOTO', name: 'b.jpg', media_type: 'photo', mime_type: 'image/jpeg', size_bytes: 9 },
    { file_unique_id: 'c', file_id: 'DOC', name: 'c.pdf', media_type: 'document', mime_type: 'application/pdf', size_bytes: 9 },
  ];
  for (const file of files) await rest('/files', { user_id: 7, ...file });
});
after(() => mf?.dispose());

async function rest(path, body) {
  const res = await mf.dispatchFetch(`https://w.test${path}`, {
    method: 'POST', headers: { 'X-API-Key': 'test-api-key-0123456789abcdef' }, body: JSON.stringify(body),
  });
  return res.json();
}

function initData(id) {
  const fields = { auth_date: String(Math.floor(Date.now() / 1000)), user: JSON.stringify({ id }) };
  const check = Object.entries(fields).map(([k, v]) => `${k}=${v}`).sort().join('\n');
  const secret = createHmac('sha256', 'WebAppData').update(BOT_TOKEN).digest();
  return new URLSearchParams({ ...fields, hash: createHmac('sha256', secret).update(check).digest('hex') }).toString();
}

async function app(name, input = {}) {
  const res = await mf.dispatchFetch(`https://w.test/app/${name}`, {
    method: 'POST', headers: { 'X-Telegram-Init-Data': initData(7) }, body: JSON.stringify(input),
  });
  return { status: res.status, timing: res.headers.get('server-timing'), data: await res.json() };
}

const names = (page) => page.data.files.map((f) => f.name).sort();

test('one call returns profile, folders and files with timings, without Telegram ids', async () => {
  const page = await app('library');
  assert.deepEqual(Object.keys(page.data).sort(), ['files', 'folders', 'is_pro', 'next_cursor']);
  assert.equal(page.data.files.length, 3);
  assert.match(page.timing, /auth;dur=\d.*db;dur=\d.*sql;dur=.*total;dur=\d/);
  assert.doesNotMatch(JSON.stringify(page.data.files), /VIDEO|PHOTO|DOC|tg_file_id|thumb_file_id/);
  assert.equal(page.data.files.filter((f) => f.thumb_url).length, 2);
});

test('tabs and sort order', async () => {
  assert.deepEqual(names(await app('library', { group: 'video' })), ['a.mp4']);
  assert.deepEqual(names(await app('library', { group: 'photo' })), ['b.jpg']);
  assert.deepEqual(names(await app('files', { group: 'document' })), ['c.pdf']);
  assert.equal((await app('files', { group: "x' OR 1=1" })).status, 400);
  assert.deepEqual((await app('files', { sort: 'old' })).data.files.map((f) => f.name), ['a.mp4', 'b.jpg', 'c.pdf']);
});

test('thumbnails are signed, served and cached; downloads reuse the file path', async () => {
  const { files } = (await app('library')).data;
  const video = files.find((f) => f.name === 'a.mp4');
  outbound.length = 0;
  for (let i = 0; i < 2; i++) {
    const res = await mf.dispatchFetch(video.thumb_url);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'image/jpeg');
    assert.match(res.headers.get('cache-control'), /^private, max-age=\d+, immutable$/);
    assert.equal(await res.text(), 'bytes');
  }
  assert.deepEqual(outbound, ['getFile', 'file']);

  const { url } = (await app('openLink', { file_id: video.id })).data;
  outbound.length = 0;
  for (let i = 0; i < 2; i++) assert.equal(await (await mf.dispatchFetch(url)).text(), 'bytes');
  assert.deepEqual(outbound, ['getFile', 'file']);

  // A thumbnail ticket is not a download ticket, and the other way round.
  for (const swapped of [video.thumb_url.replace('/thumb/', '/dl/'), url.replace('/dl/', '/thumb/')]) {
    const res = await mf.dispatchFetch(swapped);
    assert.equal(res.status, 403);
    await res.text();
  }
});

test('private folders send no files or thumbnails until unlocked', async () => {
  const { folder } = await rest('/folders', { user_id: 7, name: 'Sir', is_private: true });
  await rest('/files', { user_id: 7, folder_id: folder.id, file_unique_id: 's', file_id: 'SECRET', name: 's.jpg', media_type: 'photo', size_bytes: 9 });
  assert.ok(!names(await app('library')).includes('s.jpg'));
  assert.equal((await app('library', { folder_id: folder.id })).status, 403);
  assert.deepEqual(names(await app('library', { folder_id: folder.id, unlocked: true })), ['s.jpg']);
});

test('index.html names the current asset versions', () => {
  execFileSync(process.execPath, [fileURLToPath(new URL('../scripts/version-assets.js', import.meta.url)), '--check']);
});
