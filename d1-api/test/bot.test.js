// Webhook and Mini App, end to end on workerd with an in-memory D1; Telegram is faked.
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { after, before, test } from 'node:test';
import { startWorker } from './worker.js';

const BOT_TOKEN = '000000:synthetic-token-for-tests';
const HOOK = 'test-webhook-secret-0123456789abcdef';
let mf;
let db;
const calls = [];
let failing = null;

before(async () => {
  ({ mf, db } = await startWorker({
    async telegram(request) {
      const method = new URL(request.url).pathname.split('/').pop();
      const type = request.headers.get('content-type') || '';
      const body = type.includes('json') ? await request.json() : await request.text();
      calls.push({ method, body });
      if (method === failing) return { ok: false, error_code: 403, description: 'blocked' };
      return { ok: true, result: method === 'createInvoiceLink' ? 'https://t.me/$invoice' : {} };
    },
  }));
});
after(() => mf?.dispose());

const sent = (method) => calls.filter((c) => c.method === method).map((c) => c.body);
const user = { id: 7 };
const base = { from: user, chat: { id: 7, type: 'private' }, message_id: 5, date: 100 };

async function hook(update, secret = HOOK) {
  calls.length = 0;
  const res = await mf.dispatchFetch('https://w.test/webhook', {
    method: 'POST',
    headers: secret ? { 'X-Telegram-Bot-Api-Secret-Token': secret } : {},
    body: JSON.stringify({ update_id: 1, ...update }),
  });
  await res.text();
  return res.status;
}

function initData({ id = 7, age = 0, token = BOT_TOKEN } = {}) {
  const fields = { auth_date: String(Math.floor(Date.now() / 1000) - age), query_id: 'q', user: JSON.stringify({ id }) };
  const check = Object.entries(fields).map(([k, v]) => `${k}=${v}`).sort().join('\n');
  const secret = createHmac('sha256', 'WebAppData').update(token).digest();
  return new URLSearchParams({ ...fields, hash: createHmac('sha256', secret).update(check).digest('hex') }).toString();
}

async function app(name, input = {}, data = initData()) {
  calls.length = 0;
  const res = await mf.dispatchFetch(`https://w.test/app/${name}`, {
    method: 'POST', headers: { 'X-Telegram-Init-Data': data }, body: JSON.stringify(input),
  });
  return { status: res.status, data: await res.json() };
}

test('the webhook needs the secret token', async () => {
  assert.equal(await hook({ message: { ...base, text: '/start' } }, null), 401);
  assert.equal(await hook({ message: { ...base, text: '/start' } }, 'wrong'.repeat(8)), 401);
  assert.equal(calls.length, 0);
  assert.equal(await hook({ message: { ...base, text: '/start' } }), 200);
  assert.equal(sent('sendMessage')[0].reply_markup.inline_keyboard[0][0].web_app.url, 'https://w.test/');
});

test('every media kind is stored with its message position', async () => {
  const kinds = ['video', 'document', 'audio', 'voice', 'video_note', 'animation'];
  for (const [i, kind] of kinds.entries()) {
    await hook({ message: { ...base, message_id: 10 + i, [kind]: { file_id: kind, file_unique_id: `u-${kind}`, file_size: 30 * 1024 * 1024 } } });
    assert.match(sent('sendMessage')[0].text, /Saqlandi[\s\S]*o‘chirmang/);
  }
  await hook({ message: { ...base, message_id: 20, photo: [{ file_id: 's' }, { file_id: 'L', file_unique_id: 'u-p', file_size: 9 }] } });
  const { results } = await db.prepare('SELECT media_type, file_id, chat_id, message_id FROM files ORDER BY message_id').all();
  assert.equal(results.length, 7);
  assert.deepEqual(results.at(-1), { media_type: 'photo', file_id: 'L', chat_id: 7, message_id: 20 });
});

test('groups are ignored and a failing Telegram call does not cause a retry loop', async () => {
  assert.equal(await hook({ message: { ...base, chat: { id: -1, type: 'group' }, text: '/start' } }), 200);
  assert.equal(calls.length, 0);
  failing = 'sendMessage';
  assert.equal(await hook({ message: { ...base, text: 'salom' } }), 200);
  failing = null;
});

test('Stars: only the exact invoice passes and the receipt makes the user Pro', async () => {
  const query = { id: 'q', from: user, currency: 'XTR', total_amount: 100, invoice_payload: 'pro:7' };
  for (const patch of [{}, { total_amount: 1 }, { invoice_payload: 'pro:8' }]) {
    await hook({ pre_checkout_query: { ...query, ...patch } });
    assert.equal(sent('answerPreCheckoutQuery')[0].ok, Object.keys(patch).length === 0);
  }
  const payment = { currency: 'XTR', total_amount: 100, invoice_payload: 'pro:7', telegram_payment_charge_id: 'c1' };
  assert.equal(await hook({ message: { ...base, successful_payment: payment } }), 200);
  assert.equal(await db.prepare('SELECT is_pro FROM users WHERE telegram_id = 7').first('is_pro'), 1);
  // No charge id: it cannot be recorded, so Telegram must deliver it again.
  assert.equal(await hook({ message: { ...base, successful_payment: { ...payment, telegram_payment_charge_id: '' } } }), 500);
});

test('the Mini App accepts only fresh, correctly signed init data', async () => {
  assert.equal((await app('library', {}, '')).status, 401);
  assert.equal((await app('library', {}, initData({ token: 'other' }))).status, 401);
  assert.equal((await app('library', {}, initData({ age: 2 * 86400 }))).status, 401);
  assert.equal((await app('library', {}, initData().replace('%3A7', '%3A8'))).status, 401);
  assert.equal((await app('nothing')).status, 404);
  assert.equal((await app('constructor')).status, 404);
  const mine = await app('library', { user_id: 99 });
  assert.equal(mine.data.files.length, 7);
  assert.equal(mine.data.is_pro, true);
  assert.equal((await app('library', {}, initData({ id: 8 }))).data.files.length, 0);
});

test('resend, lock, export and invoice work from the Mini App', async () => {
  const { data } = await app('library');
  const video = data.files.find((f) => f.media_type === 'video');
  assert.equal((await app('resend', { file_id: video.id }, initData({ id: 8 }))).status, 404);
  await app('resend', { file_id: video.id });
  assert.deepEqual(sent('sendVideo')[0], { chat_id: 7, video: 'video' });
  await app('setPrivate', { folder_id: video.folder_id, is_private: true });
  assert.equal((await app('openLink', { file_id: video.id })).data.error, 'folder_locked');
  await hook({ callback_query: { id: 'cb', from: user, data: `open:${video.id}` } });
  assert.match(sent('answerCallbackQuery')[0].text, /Maxfiy/);
  assert.equal(sent('sendVideo').length, 0);
  assert.equal((await app('exportData')).data.count, 7);
  assert.match(sent('sendDocument')[0], /hugecloud-export\.json/);
  assert.equal((await app('invoice')).data.link, 'https://t.me/$invoice');
});
