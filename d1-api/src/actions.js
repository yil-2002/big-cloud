// Actions shared by the bot and the Mini App. `ctx` is { api, d1, origin }.
import { resendCall } from './media.js';

export const PRO_PRICE_STARS = 100;
export const proPayload = (userId) => `pro:${userId}`;

export const isProInvoice = (userId, currency, amount, payload) =>
  currency === 'XTR' && amount === PRO_PRICE_STARS && payload === proPayload(userId);

export const createProLink = (ctx, userId) =>
  ctx.api('createInvoiceLink', {
    title: 'HugeCloud Pro',
    description: 'HugeCloud Pro (bir martalik)',
    payload: proPayload(userId),
    currency: 'XTR',
    prices: [{ label: 'HugeCloud Pro', amount: PRO_PRICE_STARS }],
  });

export async function resendFile(ctx, userId, fileId, unlocked = false) {
  const { file } = await ctx.d1('GET', `/files/${Number(fileId)}`, { query: { user_id: userId, unlocked: unlocked ? 1 : 0 } });
  const [method, params] = resendCall(userId, file);
  await ctx.api(method, params);
  return { ok: true };
}

export async function sendExport(ctx, userId) {
  const dump = await ctx.d1('GET', '/export', { query: { user_id: userId } });
  const form = new FormData();
  form.set('chat_id', String(userId));
  form.set('caption', `Zaxira: ${dump.files.length} ta fayl${dump.truncated ? ' (ro‘yxat qisqartirildi)' : ''}.`);
  form.set('document', new Blob([JSON.stringify(dump, null, 2)], { type: 'application/json' }), 'hugecloud-export.json');
  await ctx.api('sendDocument', form);
  return { count: dump.files.length };
}
