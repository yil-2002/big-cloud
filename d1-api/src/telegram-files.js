// Fetching file bytes from Telegram with caching. The bot token never leaves the Worker.
// Two caches: isolate memory (always works) and the Cache API (shared per location).
import { HttpError } from './errors.js';

const PATH_TTL = 50 * 60; // Telegram keeps a file_path valid for at least an hour.
const MEDIA_CACHE_LIMIT = 5 * 1024 * 1024;
const MAX_PATHS = 2000;
const paths = new Map();

const cacheKey = (kind, fileId) => new Request(`https://cache.hugecloud.invalid/${kind}/${encodeURIComponent(fileId)}`);

export async function timed(timings, name, promise) {
  const start = Date.now();
  try {
    return await promise;
  } finally {
    timings.push(`${name};dur=${Date.now() - start}`);
  }
}

async function filePath(botToken, fileId, ctx, timings, fresh = false) {
  const start = Date.now();
  const done = (path, source) => {
    timings.push(`getfile;dur=${Date.now() - start};desc="${source}"`);
    return path;
  };
  const key = cacheKey('path', fileId);
  if (!fresh) {
    const memory = paths.get(fileId);
    if (memory && memory.expires > Date.now()) return done(memory.path, 'memory');
    const cached = await caches.default.match(key);
    if (cached) return done(await cached.text(), 'edge');
  }
  const res = await fetch(`https://api.telegram.org/bot${botToken}/getFile?file_id=${encodeURIComponent(fileId)}`);
  const data = await res.json();
  if (!data.ok) throw new HttpError(502, 'telegram_get_file_failed');
  const path = data.result.file_path;
  if (paths.size >= MAX_PATHS) paths.delete(paths.keys().next().value);
  paths.set(fileId, { path, expires: Date.now() + PATH_TTL * 1000 });
  ctx.waitUntil(caches.default.put(key, new Response(path, { headers: { 'Cache-Control': `max-age=${PATH_TTL}` } })));
  return done(path, 'telegram');
}

// Returns Telegram's response (or the cached copy). `size` decides whether the body may be
// cached; Range requests are streamed through so video seeking stays cheap.
export async function telegramFile({ request, botToken, fileId, size, ctx, timings }) {
  const range = request.headers.get('Range');
  const cacheable = request.method === 'GET' && !range && size <= MEDIA_CACHE_LIMIT;
  const key = cacheKey('media', fileId);
  if (cacheable) {
    const cached = await caches.default.match(key);
    if (cached) {
      timings.push('media;desc="edge-hit"');
      return cached;
    }
  }
  const download = async (fresh) => {
    const path = await filePath(botToken, fileId, ctx, timings, fresh);
    return timed(timings, 'fetch', fetch(`https://api.telegram.org/file/bot${botToken}/${path}`, {
      method: request.method,
      headers: range ? { Range: range } : {},
    }));
  };
  let upstream = await download(false);
  if (upstream.status === 404) upstream = await download(true); // the cached path expired
  if (!upstream.ok && upstream.status !== 416) throw new HttpError(502, 'telegram_download_failed');
  if (cacheable && upstream.status === 200) {
    const copy = new Response(upstream.clone().body, upstream);
    copy.headers.set('Cache-Control', 'max-age=86400');
    copy.headers.delete('Set-Cookie');
    ctx.waitUntil(caches.default.put(key, copy));
  }
  return upstream;
}
