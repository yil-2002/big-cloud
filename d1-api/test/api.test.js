// Integration tests: the real Worker on workerd with an in-memory D1; Telegram is faked.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { Response } from 'miniflare';
import { startWorker } from './worker.js';

const KEY = 'test-api-key-0123456789abcdef';
let bigId;
let mf;

before(async () => {
  ({ mf } = await startWorker({
    outbound(request) {
      const url = new URL(request.url);
      if (url.pathname.endsWith('/getFile')) {
        return new Response(JSON.stringify({ ok: true, result: { file_path: 'videos/x.mp4' } }));
      }
      return new Response('BYTES', { headers: { 'Content-Length': '5' } });
    },
  }));
});

after(() => mf?.dispose());

async function call(method, route, body, key = KEY) {
  const res = await mf.dispatchFetch(`http://api.test${route}`, {
    method,
    headers: key ? { 'X-API-Key': key } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, data: await res.json() };
}

const media = (extra) => ({
  user_id: 1, file_id: 'F1', file_unique_id: 'U1', name: 'clip_100%.mp4', mime_type: 'video/mp4',
  size_bytes: 1000, media_type: 'video', chat_id: 1, message_id: 10, ...extra,
});

test('requests without the right key are rejected', async () => {
  assert.equal((await call('GET', '/folders?user_id=1', null, null)).status, 401);
  assert.equal((await call('GET', '/folders?user_id=1', null, 'wrong')).status, 401);
});

test('files are sorted into folders by type and de-duplicated', async () => {
  const first = await call('POST', '/files', media());
  assert.equal(first.status, 201);
  assert.equal(first.data.folder.name, 'Videolar');
  const again = await call('POST', '/files', media({ file_id: 'F1b', message_id: 11 }));
  assert.equal(again.data.duplicate, true);
  assert.equal(again.data.file.id, first.data.file.id);
  const doc = await call('POST', '/files', media({
    file_unique_id: 'U2', media_type: 'document', mime_type: 'application/zip', name: 'big.zip', size_bytes: 50 * 1024 * 1024,
  }));
  assert.equal(doc.data.folder.name, 'Hujjatlar');
  bigId = doc.data.file.id;
  assert.equal((await call('POST', '/files', media({ media_type: 'sticker' }))).status, 400);
});

test('search treats % literally and never crosses users', async () => {
  assert.equal((await call('GET', '/files/search?user_id=1&q=100%25')).data.files.length, 1);
  assert.equal((await call('GET', '/files/search?user_id=1&q=%25zip')).data.files.length, 0);
  assert.equal((await call('GET', '/files/search?user_id=2&q=clip')).data.files.length, 0);
  assert.equal((await call('GET', '/files/1?user_id=2')).status, 404);
});

test('private folders stay hidden until unlocked, including subfolders', async () => {
  const folders = (await call('GET', '/folders?user_id=1')).data.folders;
  const videos = folders.find((f) => f.name === 'Videolar');
  const child = await call('POST', '/folders', { user_id: 1, name: 'ichki', parent_id: videos.id });
  await call('PATCH', `/folders/${videos.id}`, { user_id: 1, is_private: 1 });
  const after_ = (await call('GET', '/folders?user_id=1')).data.folders;
  assert.equal(after_.find((f) => f.id === child.data.folder.id).is_private, 1);
  assert.equal((await call('GET', '/files/search?user_id=1&q=clip')).data.files.length, 0);
  assert.equal((await call('GET', `/files?user_id=1&folder_id=${videos.id}`)).status, 403);
  assert.equal((await call('GET', '/files/1/link?user_id=1')).status, 403);
  assert.equal((await call('PATCH', `/folders/${videos.id}`, { user_id: 1, is_private: 0 })).status, 403);
  assert.equal((await call('GET', '/files/search?user_id=1&q=clip&unlocked=1')).data.files.length, 1);
  assert.equal((await call('POST', '/folders', { user_id: 1, name: 'ichki', parent_id: videos.id })).status, 409);
});

test('small files go through the Bot API proxy, large ones through the bridge', async () => {
  const small = (await call('GET', '/files/1/link?user_id=1&unlocked=1')).data;
  assert.equal(small.via, 'bot_api');
  assert.ok(!small.url.includes('synthetic-token'));
  const res = await mf.dispatchFetch(small.url);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'video/mp4');
  assert.equal(await res.text(), 'BYTES');
  assert.equal((await mf.dispatchFetch(`${small.url}x`)).status, 403);

  const big = (await call('GET', `/files/${bigId}/link?user_id=1`)).data;
  assert.equal(big.via, 'bridge');
  assert.ok(big.url.startsWith('https://bridge.example/api/bridge/'));
});

test('payments make a user Pro idempotently and export holds only own data', async () => {
  assert.equal((await call('POST', '/users/upsert', { telegram_id: 1, is_pro: 1 })).data.user.is_pro, 0);
  for (let i = 0; i < 2; i++) await call('POST', '/payments', { user_id: 1, charge_id: 'c1', amount: 100 });
  const dump = (await call('GET', '/export?user_id=1')).data;
  assert.equal(dump.user.is_pro, 1);
  assert.equal(dump.files.length, 2);
  assert.equal((await call('GET', '/export?user_id=2')).data.files.length, 0);
});
