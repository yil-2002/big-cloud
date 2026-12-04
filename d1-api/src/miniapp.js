// Mini App endpoints: POST /app/<name>. The user comes only from verified initData.
import { createProLink, resendFile, sendExport } from './actions.js';
import { HttpError, appPage, firstScreen, sameSecret } from './api.js';

const MAX_AGE = 24 * 60 * 60;
const CLOCK_SKEW = 5 * 60;
const encoder = new TextEncoder();

async function hmac(key, text) {
  const imported = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', imported, encoder.encode(text)));
}

// https://core.telegram.org/bots/webapps#validating-data-received-via-the-mini-app
export async function verifyInitData(initData, botToken, now = Date.now() / 1000) {
  const params = new URLSearchParams(initData);
  const hash = params.get('hash') || '';
  params.delete('hash');
  const check = [...params].map(([k, v]) => `${k}=${v}`).sort().join('\n');
  const secret = await hmac(encoder.encode('WebAppData'), botToken);
  const expected = [...(await hmac(secret, check))].map((b) => b.toString(16).padStart(2, '0')).join('');
  if (!(await sameSecret(hash, expected))) throw new HttpError(401, 'bad_init_data');
  const age = now - Number(params.get('auth_date'));
  if (!(age < MAX_AGE && age > -CLOCK_SKEW)) throw new HttpError(401, 'init_data_expired');
  const user = JSON.parse(params.get('user') || 'null');
  if (!Number.isSafeInteger(user?.id)) throw new HttpError(401, 'no_user');
  return user.id;
}

const unlocked = (input) => (input.unlocked === true ? 1 : 0);

// What to list: a folder, a tab, a search, or everything.
function listing(userId, input) {
  const q = String(input.q || '').trim();
  if (q.length > 100) throw new HttpError(400, 'bad_q');
  return {
    userId,
    q: q || null,
    folderId: Number.isSafeInteger(input.folder_id) && input.folder_id > 0 ? input.folder_id : null,
    group: String(input.group || ''),
    sort: input.sort === 'old' ? 'old' : 'new',
    unlocked: Boolean(unlocked(input)),
    cursor: String(input.cursor || ''),
  };
}

export const endpoints = {
  // First screen. Further pages and searches use `files`, which skips profile and folders.
  library: (ctx, userId, input) => firstScreen(ctx.env, ctx.origin, listing(userId, input), ctx.timings),
  files: (ctx, userId, input) => appPage(ctx.env, ctx.origin, listing(userId, input), ctx.timings),
  createFolder: (ctx, userId, input) =>
    ctx.d1('POST', '/folders', {
      body: { user_id: userId, name: String(input.name || ''), parent_id: Number(input.parent_id) || null, is_private: input.is_private === true },
    }),
  setPrivate: (ctx, userId, input) =>
    ctx.d1('PATCH', `/folders/${Number(input.folder_id)}`, {
      body: { user_id: userId, is_private: input.is_private === true, unlocked: unlocked(input) },
    }),
  moveFile: (ctx, userId, input) =>
    ctx.d1('PATCH', `/files/${Number(input.file_id)}`, {
      body: { user_id: userId, folder_id: Number(input.folder_id), unlocked: unlocked(input) },
    }),
  openLink: (ctx, userId, input) =>
    ctx.d1('GET', `/files/${Number(input.file_id)}/link`, { query: { user_id: userId, unlocked: unlocked(input) } }),
  resend: (ctx, userId, input) => resendFile(ctx, userId, input.file_id, input.unlocked === true),
  exportData: (ctx, userId) => sendExport(ctx, userId),
  invoice: async (ctx, userId) => ({ link: await createProLink(ctx, userId) }),
};
