// HugeCloud Worker: Telegram webhook, Mini App endpoints, REST API and downloads.
// Static Mini App files in public/ are served by Cloudflare Assets before this code.
import { HttpError, download, json, requireSecret, restApi, sameSecret, store, thumbnail } from './api.js';
import { handleUpdate } from './bot.js';
import { endpoints, verifyInitData } from './miniapp.js';
import { botApi } from './telegram.js';

// Two layers. The [[ratelimits]] binding spans a Cloudflare location but is loose (a burst
// of 200 passed a limit of 60 in a live test), so each isolate also counts exactly.
// Neither is global accounting: it is a brake on abuse.
const RULES = {
  RL_APP: { limit: 60, period: 60 },
  RL_DL: { limit: 30, period: 60 },
  RL_WEBHOOK: { limit: 1000, period: 10 },
  // A grid asks for up to 50 thumbnails at once, so they are not counted as downloads.
  RL_THUMB: { limit: 600, period: 60, local: true },
};
const MAX_KEYS = 10000;
const windows = new Map();

// Fixed window. Returns the seconds left when the key is over its limit, else 0.
function overLimit(binding, key, now = Date.now()) {
  const { limit, period } = RULES[binding];
  const id = `${binding}:${key}`;
  let entry = windows.get(id);
  if (!entry || entry.reset <= now) {
    if (windows.size >= MAX_KEYS) {
      for (const [k, v] of windows) if (v.reset <= now) windows.delete(k);
      if (windows.size >= MAX_KEYS) windows.delete(windows.keys().next().value);
    }
    entry = { count: 0, reset: now + period * 1000 };
    windows.set(id, entry);
  }
  entry.count += 1;
  return entry.count > limit ? Math.max(1, Math.ceil((entry.reset - now) / 1000)) : 0;
}

async function rateLimit(env, binding, key) {
  let wait = overLimit(binding, key);
  if (!wait && env[binding] && !(await env[binding].limit({ key })).success) wait = RULES[binding].period;
  if (!env[binding] && !RULES[binding].local) console.error('rate limit binding missing', binding);
  if (wait) throw new HttpError(429, 'rate_limited', { 'Retry-After': String(wait) });
}

const ipKey = (request) => `ip:${request.headers.get('CF-Connecting-IP') || 'unknown'}`;

// Signed-in callers are counted per user, so people behind one mobile NAT do not share a
// quota. Requests that fail the check are counted per IP.
async function identify(env, request, binding, check) {
  try {
    return await check();
  } catch (error) {
    await rateLimit(env, binding, ipKey(request));
    throw error;
  }
}

const context = (env, url, timings = []) => ({
  env,
  timings,
  origin: url.origin,
  api: botApi(requireSecret(env, 'BOT_TOKEN')),
  d1: (method, path, options) => store(env, url.origin, method, path, options),
});

async function readJson(request, limit) {
  const text = await request.text();
  if (text.length > limit) throw new HttpError(413, 'body_too_large');
  try {
    return JSON.parse(text || '{}') || {};
  } catch {
    throw new HttpError(400, 'bad_json');
  }
}

async function webhook(request, env, url) {
  const secret = requireSecret(env, 'WEBHOOK_SECRET');
  if (!(await sameSecret(request.headers.get('X-Telegram-Bot-Api-Secret-Token') || '', secret))) {
    throw new HttpError(401, 'unauthorized');
  }
  // Counted only after the secret check, so strangers cannot use up Telegram's quota.
  await rateLimit(env, 'RL_WEBHOOK', 'telegram');
  const update = await readJson(request, 1024 * 1024);
  try {
    await handleUpdate(context(env, url), update);
  } catch (error) {
    console.error('update failed', error.message);
    // Only a payment receipt is worth redelivering; anything else would loop.
    if (update.message?.successful_payment) return json({ error: 'retry' }, 500);
    const chatId = update.message?.chat?.type === 'private' && update.message.chat.id;
    if (chatId) {
      await context(env, url)
        .api('sendMessage', { chat_id: chatId, text: 'Xizmat vaqtincha ishlamayapti, birozdan keyin qayta urinib ko‘ring.' })
        .catch(() => {});
    }
  }
  return json({ ok: true });
}

async function miniApp(request, env, url, name) {
  const started = Date.now();
  const timings = [];
  const run = Object.hasOwn(endpoints, name) ? endpoints[name] : null;
  if (!run) throw new HttpError(404, 'not_found');
  // The Mini App is same-origin, so no CORS headers are sent and other origins are refused.
  const origin = request.headers.get('Origin');
  if (origin && origin !== url.origin) throw new HttpError(403, 'bad_origin');
  const token = requireSecret(env, 'BOT_TOKEN');
  const userId = await identify(env, request, 'RL_APP', () =>
    verifyInitData(request.headers.get('X-Telegram-Init-Data') || '', token));
  await rateLimit(env, 'RL_APP', `user:${userId}`);
  timings.push(`auth;dur=${Date.now() - started}`);
  const result = await run(context(env, url, timings), userId, await readJson(request, 16 * 1024));
  timings.push(`total;dur=${Date.now() - started}`);
  return json(result, 200, { 'Server-Timing': timings.join(', ') });
}

// /dl and /thumb: counted per user from the signed ticket, otherwise per IP.
async function signedFile(request, env, ctx, binding, handler, token) {
  let counted = false;
  try {
    return await handler({
      request, env, ctx, token, timings: [],
      onTicket: async (ticket) => {
        counted = true;
        await rateLimit(env, binding, `user:${ticket.u}`);
      },
    });
  } catch (error) {
    if (!counted) await rateLimit(env, binding, ipKey(request));
    throw error;
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    try {
      if (url.pathname === '/health') return json({ ok: true });

      if (url.pathname === '/webhook' && request.method === 'POST') return await webhook(request, env, url);

      const app = url.pathname.match(/^\/app\/(\w+)$/);
      if (app && request.method === 'POST') return await miniApp(request, env, url, app[1]);

      const signed = url.pathname.match(/^\/(dl|thumb)\/([\w.-]+)$/);
      if (signed && (request.method === 'GET' || request.method === 'HEAD')) {
        const [binding, handler] = signed[1] === 'dl' ? ['RL_DL', download] : ['RL_THUMB', thumbnail];
        return await signedFile(request, env, ctx, binding, handler, signed[2]);
      }

      const key = requireSecret(env, 'API_KEY');
      if (!(await sameSecret(request.headers.get('X-API-Key') || '', key))) throw new HttpError(401, 'unauthorized');
      return await restApi(request, env, url);
    } catch (error) {
      if (error instanceof HttpError) return json({ error: error.code }, error.status, error.headers);
      console.error('unhandled', error.message);
      return json({ error: 'internal' }, 500);
    }
  },
};
