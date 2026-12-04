// Metadata operations on D1. The same routes serve the X-API-Key REST API and, in
// process, the bot and the Mini App. Callers are trusted for `user_id`; every query
// is still scoped by it.

import { HttpError, SECURITY_HEADERS } from './errors.js';
import { telegramFile, timed } from './telegram-files.js';

export { HttpError };

const BOT_API_LIMIT = 20 * 1024 * 1024;
const THUMB_PHOTO_LIMIT = 5 * 1024 * 1024;
const LINK_TTL = 6 * 60 * 60;
const MAX_BODY = 16 * 1024;
const EXPORT_LIMIT = 20000;
const PAGE = 50;
const MAX_FOLDERS = 500;

const MEDIA_TYPES = ['photo', 'video', 'document', 'audio', 'voice', 'video_note', 'animation'];

export const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...SECURITY_HEADERS, ...headers },
  });

// ---------- validation ----------

function int(value, name, { min = 1, optional = false, fallback = null } = {}) {
  if (value === undefined || value === null || value === '') {
    if (optional) return fallback;
    throw new HttpError(400, `missing_${name}`);
  }
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < min) throw new HttpError(400, `bad_${name}`);
  return n;
}

function str(value, name, { max = 512, optional = false } = {}) {
  if (value === undefined || value === null || value === '') {
    if (optional) return null;
    throw new HttpError(400, `missing_${name}`);
  }
  if (typeof value !== 'string' || value.length > max) throw new HttpError(400, `bad_${name}`);
  return value;
}

const flag = (value) => value === true || value === 1 || value === '1';

function folderName(value) {
  const name = str(value, 'name', { max: 128 }).trim();
  if (!name) throw new HttpError(400, 'missing_name');
  return name;
}

async function body(request) {
  const text = await request.text();
  if (text.length > MAX_BODY) throw new HttpError(413, 'body_too_large');
  try {
    const data = JSON.parse(text);
    if (data && typeof data === 'object' && !Array.isArray(data)) return data;
  } catch {
    // falls through to the error below
  }
  throw new HttpError(400, 'bad_json');
}

// ---------- crypto ----------

const encoder = new TextEncoder();
const b64url = (bytes) =>
  btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const fromB64url = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));

export async function sameSecret(a, b) {
  const [x, y] = await Promise.all([a, b].map((v) => crypto.subtle.digest('SHA-256', encoder.encode(v))));
  const left = new Uint8Array(x);
  const right = new Uint8Array(y);
  let diff = 0;
  for (let i = 0; i < left.length; i++) diff |= left[i] ^ right[i];
  return diff === 0;
}

export function requireSecret(env, name) {
  const value = env[name];
  if (!value || value.length < 24) throw new HttpError(500, `server_missing_${name.toLowerCase()}`);
  return value;
}

async function hmac(secret, text) {
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return b64url(await crypto.subtle.sign('HMAC', key, encoder.encode(text)));
}

export async function signTicket(secret, payload) {
  const data = b64url(encoder.encode(JSON.stringify(payload)));
  return `${data}.${await hmac(secret, data)}`;
}

async function verifyTicket(secret, token, kind) {
  const [data, signature, extra] = token.split('.');
  if (!data || !signature || extra !== undefined || !(await sameSecret(signature, await hmac(secret, data)))) {
    throw new HttpError(403, 'invalid_ticket');
  }
  const payload = JSON.parse(new TextDecoder().decode(fromB64url(data)));
  if (payload.k !== kind || payload.exp < Date.now() / 1000) throw new HttpError(403, 'expired_ticket');
  return payload;
}

// ---------- data helpers ----------

const ensureUser = (db, userId) =>
  db.prepare('INSERT OR IGNORE INTO users (telegram_id) VALUES (?)').bind(userId).run();

async function ownFolder(db, userId, folderId) {
  const row = await db.prepare('SELECT * FROM folders WHERE id = ? AND user_id = ?').bind(folderId, userId).first();
  if (!row) throw new HttpError(404, 'folder_not_found');
  return row;
}

async function ownFile(db, userId, fileId, unlocked) {
  const row = await db
    .prepare(
      `SELECT f.*, IFNULL(d.is_private, 0) AS is_private FROM files f
       LEFT JOIN folders d ON d.id = f.folder_id WHERE f.id = ? AND f.user_id = ?`,
    )
    .bind(fileId, userId)
    .first();
  if (!row) throw new HttpError(404, 'file_not_found');
  if (row.is_private && !unlocked) throw new HttpError(403, 'folder_locked');
  return row;
}

export function autoFolderName(mediaType, mime = '') {
  const kind = String(mime || '').split('/')[0];
  if (['video', 'video_note', 'animation'].includes(mediaType)) return 'Videolar';
  if (mediaType === 'photo') return 'Rasmlar';
  if (mediaType === 'audio' || mediaType === 'voice') return 'Audio';
  return { video: 'Videolar', image: 'Rasmlar', audio: 'Audio' }[kind] || 'Hujjatlar';
}

async function rootFolderId(db, userId, name) {
  await db.prepare('INSERT OR IGNORE INTO folders (user_id, name) VALUES (?, ?)').bind(userId, name).run();
  const row = await db
    .prepare('SELECT id FROM folders WHERE user_id = ? AND parent_id IS NULL AND name = ?')
    .bind(userId, name)
    .first();
  return row.id;
}

// Fixed SQL per Mini App tab; the key is checked against this list, never interpolated.
const GROUPS = {
  video: "f.media_type IN ('video', 'video_note', 'animation')",
  photo: "(f.media_type = 'photo' OR f.mime_type LIKE 'image/%')",
  audio: "f.media_type IN ('audio', 'voice')",
  document: "f.media_type = 'document'",
};

// PAGE rows at a time. The cursor is the last row seen, so a later page does not re-read
// the earlier ones (OFFSET would, and D1 bills every row read).
function pageStatement(db, { userId, folderId = null, q = null, group = '', sort = 'new', unlocked, cursor }) {
  const where = ['f.user_id = ?'];
  const binds = [userId];
  const oldest = sort === 'old';
  if (folderId !== null) {
    where.push('f.folder_id = ?');
    binds.push(folderId);
  }
  if (q !== null) {
    // Not LIKE: D1 rejects patterns over 50 bytes. lower() folds ASCII, as LIKE did.
    where.push('instr(lower(f.name), lower(?)) > 0');
    binds.push(q);
  }
  if (group && group !== 'all') {
    if (!Object.hasOwn(GROUPS, group)) throw new HttpError(400, 'bad_group');
    where.push(GROUPS[group]);
  }
  if (!unlocked) where.push('IFNULL(d.is_private, 0) = 0');
  if (cursor) {
    const match = /^(\d{1,12})\.(\d{1,15})$/.exec(cursor);
    if (!match) throw new HttpError(400, 'bad_cursor');
    where.push(`(f.created_at, f.id) ${oldest ? '>' : '<'} (?, ?)`);
    binds.push(Number(match[1]), Number(match[2]));
  }
  const direction = oldest ? 'ASC' : 'DESC';
  return db
    .prepare(
      `SELECT f.id, f.folder_id, f.name, f.mime_type, f.size_bytes, f.media_type, f.created_at,
              f.file_id AS tg_file_id, t.thumb_file_id, IFNULL(d.is_private, 0) AS is_private
       FROM files f
       LEFT JOIN folders d ON d.id = f.folder_id
       LEFT JOIN file_thumbs t ON t.file_id = f.id
       WHERE ${where.join(' AND ')}
       ORDER BY f.created_at ${direction}, f.id ${direction} LIMIT ${PAGE + 1}`,
    )
    .bind(...binds);
}

const publicFile = ({ tg_file_id, thumb_file_id, is_private, ...file }) => file;

function toPage(rows) {
  const files = rows.slice(0, PAGE);
  const last = files.at(-1);
  return { files, next_cursor: rows.length > PAGE ? `${last.created_at}.${last.id}` : null };
}

async function filePage(db, options) {
  const page = toPage((await pageStatement(db, options).all()).results);
  return { ...page, files: page.files.map(publicFile) };
}

// Signed thumbnail addresses. The expiry is rounded to the day so the address stays the
// same between visits (the browser cache can answer); private files get a short one.
async function withThumbs(env, origin, userId, page) {
  const secret = requireSecret(env, 'LINK_SECRET');
  const now = Math.floor(Date.now() / 1000);
  const daily = (Math.floor(now / 86400) + 2) * 86400;
  const files = await Promise.all(
    page.files.map(async (row) => {
      const thumb = row.thumb_file_id
        || (row.media_type === 'photo' && row.size_bytes <= THUMB_PHOTO_LIMIT ? row.tg_file_id : null);
      if (!thumb) return publicFile(row);
      const ticket = await signTicket(secret, { k: 'thumb', u: userId, f: thumb, exp: row.is_private ? now + 600 : daily });
      return { ...publicFile(row), thumb_url: `${origin}/thumb/${ticket}` };
    }),
  );
  return { files, next_cursor: page.next_cursor };
}

const foldersStatement = (db, userId) =>
  db
    .prepare(
      `SELECT d.id, d.parent_id, d.name, d.is_private, IFNULL(c.n, 0) AS file_count
       FROM folders d LEFT JOIN folder_counts c ON c.folder_id = d.id
       WHERE d.user_id = ? ORDER BY d.name COLLATE NOCASE`,
    )
    .bind(userId);

// Mini App first screen: profile, folders and the first page in one D1 round trip.
export async function firstScreen(env, origin, options, timings) {
  const { userId, folderId, unlocked } = options;
  const db = env.DB;
  const statements = [
    db.prepare('INSERT OR IGNORE INTO users (telegram_id) VALUES (?)').bind(userId),
    db.prepare('SELECT is_pro FROM users WHERE telegram_id = ?').bind(userId),
    foldersStatement(db, userId),
    pageStatement(db, options),
  ];
  if (folderId !== null) {
    statements.push(db.prepare('SELECT is_private FROM folders WHERE id = ? AND user_id = ?').bind(folderId, userId));
  }
  const results = await timed(timings, 'db', db.batch(statements));
  timings.push(`sql;dur=${results.reduce((sum, r) => sum + (r.meta?.duration || 0), 0).toFixed(1)}`);
  if (folderId !== null) {
    const folder = results[4].results[0];
    if (!folder) throw new HttpError(404, 'folder_not_found');
    if (folder.is_private && !unlocked) throw new HttpError(403, 'folder_locked');
  }
  return {
    is_pro: Boolean(results[1].results[0]?.is_pro),
    folders: results[2].results,
    ...(await withThumbs(env, origin, userId, toPage(results[3].results))),
  };
}

// Mini App further pages and searches.
export async function appPage(env, origin, options, timings) {
  const { userId, folderId, unlocked } = options;
  if (folderId !== null) {
    const folder = await ownFolder(env.DB, userId, folderId);
    if (folder.is_private && !unlocked) throw new HttpError(403, 'folder_locked');
  }
  const { results } = await timed(timings, 'db', pageStatement(env.DB, options).all());
  return withThumbs(env, origin, userId, toPage(results));
}

// ---------- routes ----------

const routes = [
  ['POST', /^\/users\/upsert$/, async ({ db, request }) => {
    const data = await body(request);
    const userId = int(data.telegram_id, 'telegram_id');
    await ensureUser(db, userId);
    const user = await db.prepare('SELECT * FROM users WHERE telegram_id = ?').bind(userId).first();
    return json({ user });
  }],

  // The only way to become Pro: a recorded Stars receipt. Repeats are harmless.
  ['POST', /^\/payments$/, async ({ db, request }) => {
    const data = await body(request);
    const userId = int(data.user_id, 'user_id');
    const chargeId = str(data.charge_id, 'charge_id', { max: 256 });
    const amount = int(data.amount, 'amount');
    await ensureUser(db, userId);
    await db.batch([
      db.prepare('INSERT OR IGNORE INTO payments (charge_id, user_id, amount) VALUES (?, ?, ?)').bind(chargeId, userId, amount),
      db.prepare('UPDATE users SET is_pro = 1 WHERE telegram_id = ?').bind(userId),
    ]);
    return json({ ok: true });
  }],

  ['GET', /^\/folders$/, async ({ db, query }) => {
    const userId = int(query.get('user_id'), 'user_id');
    return json({ folders: (await foldersStatement(db, userId).all()).results });
  }],

  ['POST', /^\/folders$/, async ({ db, request }) => {
    const data = await body(request);
    const userId = int(data.user_id, 'user_id');
    const name = folderName(data.name);
    const parentId = int(data.parent_id, 'parent_id', { optional: true });
    await ensureUser(db, userId);
    const count = await db.prepare('SELECT COUNT(*) AS n FROM folders WHERE user_id = ?').bind(userId).first('n');
    if (count >= MAX_FOLDERS) throw new HttpError(409, 'too_many_folders');
    let isPrivate = flag(data.is_private) ? 1 : 0;
    if (parentId !== null) {
      const parent = await ownFolder(db, userId, parentId);
      if (parent.is_private) isPrivate = 1;
    }
    try {
      const folder = await db
        .prepare('INSERT INTO folders (user_id, parent_id, name, is_private) VALUES (?, ?, ?, ?) RETURNING *')
        .bind(userId, parentId, name, isPrivate)
        .first();
      return json({ folder }, 201);
    } catch (error) {
      if (String(error.message).includes('UNIQUE')) throw new HttpError(409, 'folder_exists');
      throw error;
    }
  }],

  // Lock or unlock a folder together with everything below it.
  ['PATCH', /^\/folders\/(\d+)$/, async ({ db, request, params }) => {
    const data = await body(request);
    const userId = int(data.user_id, 'user_id');
    const folder = await ownFolder(db, userId, int(params[0], 'folder_id'));
    const isPrivate = flag(data.is_private) ? 1 : 0;
    if (folder.is_private && !isPrivate && !flag(data.unlocked)) throw new HttpError(403, 'folder_locked');
    await db
      .prepare(
        `WITH RECURSIVE tree(id) AS (
           SELECT ?1 UNION SELECT d.id FROM folders d JOIN tree t ON d.parent_id = t.id
         )
         UPDATE folders SET is_private = ?2 WHERE user_id = ?3 AND id IN (SELECT id FROM tree)`,
      )
      .bind(folder.id, isPrivate, userId)
      .run();
    return json({ ok: true });
  }],

  ['GET', /^\/files$/, async ({ db, query }) => {
    const userId = int(query.get('user_id'), 'user_id');
    const folderId = int(query.get('folder_id'), 'folder_id', { optional: true });
    const unlocked = flag(query.get('unlocked'));
    if (folderId !== null) {
      const folder = await ownFolder(db, userId, folderId);
      if (folder.is_private && !unlocked) throw new HttpError(403, 'folder_locked');
    }
    return json(await filePage(db, { userId, folderId, unlocked, cursor: query.get('cursor') }));
  }],

  ['POST', /^\/files$/, async ({ db, request }) => {
    const data = await body(request);
    const userId = int(data.user_id, 'user_id');
    const mediaType = str(data.media_type, 'media_type', { max: 16 });
    if (!MEDIA_TYPES.includes(mediaType)) throw new HttpError(400, 'bad_media_type');
    const uniqueId = str(data.file_unique_id, 'file_unique_id', { max: 128 });
    const mime = str(data.mime_type, 'mime_type', { max: 128, optional: true });
    const record = [
      str(data.file_id, 'file_id'),
      str(data.name, 'name'),
      mime,
      int(data.size_bytes, 'size_bytes', { min: 0, optional: true, fallback: 0 }),
      mediaType,
      int(data.chat_id, 'chat_id', { optional: true }),
      int(data.message_id, 'message_id', { optional: true }),
    ];
    await ensureUser(db, userId);

    let folderId = int(data.folder_id, 'folder_id', { optional: true });
    if (folderId !== null) await ownFolder(db, userId, folderId);

    const existing = await db
      .prepare('SELECT id, folder_id FROM files WHERE user_id = ? AND file_unique_id = ?')
      .bind(userId, uniqueId)
      .first();
    if (!existing && folderId === null) folderId = await rootFolderId(db, userId, autoFolderName(mediaType, mime));

    // A re-sent file keeps its name and folder, but points at the newest message.
    const row = await db
      .prepare(
        `INSERT INTO files (user_id, folder_id, file_unique_id, file_id, name, mime_type, size_bytes, media_type, chat_id, message_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (user_id, file_unique_id) DO UPDATE SET
           file_id = excluded.file_id, chat_id = excluded.chat_id, message_id = excluded.message_id
         RETURNING id, folder_id, name`,
      )
      .bind(userId, folderId, uniqueId, ...record)
      .first();
    const thumb = str(data.thumb_file_id, 'thumb_file_id', { optional: true });
    if (thumb) {
      await db.prepare('INSERT OR REPLACE INTO file_thumbs (file_id, thumb_file_id) VALUES (?, ?)').bind(row.id, thumb).run();
    }
    const folder = row.folder_id
      ? await db.prepare('SELECT name, is_private FROM folders WHERE id = ?').bind(row.folder_id).first()
      : null;
    return json({ file: row, folder, duplicate: Boolean(existing) }, existing ? 200 : 201);
  }],

  ['GET', /^\/files\/search$/, async ({ db, query }) => {
    const userId = int(query.get('user_id'), 'user_id');
    const q = str((query.get('q') || '').trim(), 'q', { max: 100 });
    return json(await filePage(db, { userId, q, unlocked: flag(query.get('unlocked')), cursor: query.get('cursor') }));
  }],

  ['GET', /^\/files\/(\d+)$/, async ({ db, query, params }) => {
    const userId = int(query.get('user_id'), 'user_id');
    const file = await ownFile(db, userId, int(params[0], 'file'), flag(query.get('unlocked')));
    return json({ file });
  }],

  ['PATCH', /^\/files\/(\d+)$/, async ({ db, request, params }) => {
    const data = await body(request);
    const userId = int(data.user_id, 'user_id');
    const file = await ownFile(db, userId, int(params[0], 'file'), flag(data.unlocked));
    const folder = await ownFolder(db, userId, int(data.folder_id, 'folder_id'));
    await db.prepare('UPDATE files SET folder_id = ? WHERE id = ?').bind(folder.id, file.id).run();
    return json({ ok: true });
  }],

  // Up to 20 MB: this Worker proxies the Bot API. Larger: the MTProto bridge.
  ['GET', /^\/files\/(\d+)\/link$/, async ({ db, env, query, params, url }) => {
    const userId = int(query.get('user_id'), 'user_id');
    const file = await ownFile(db, userId, int(params[0], 'file'), flag(query.get('unlocked')));
    const secret = requireSecret(env, 'LINK_SECRET');
    const exp = Math.floor(Date.now() / 1000) + LINK_TTL;
    if (file.size_bytes <= BOT_API_LIMIT) {
      const ticket = await signTicket(secret, { k: 'dl', u: userId, f: file.id, exp });
      return json({ via: 'bot_api', url: `${url.origin}/dl/${ticket}` });
    }
    if (!env.BRIDGE_URL || !file.chat_id || !file.message_id) throw new HttpError(409, 'bridge_unavailable');
    const ticket = await signTicket(secret, {
      k: 'bridge', c: file.chat_id, m: file.message_id, s: file.size_bytes,
      n: file.name.slice(0, 200), t: file.mime_type || 'application/octet-stream', exp,
    });
    return json({ via: 'bridge', url: `${env.BRIDGE_URL.replace(/\/+$/, '')}/bridge/${ticket}` });
  }],

  ['GET', /^\/export$/, async ({ db, query }) => {
    const userId = int(query.get('user_id'), 'user_id');
    const [user, folders, files] = await Promise.all([
      db.prepare('SELECT telegram_id, is_pro, created_at FROM users WHERE telegram_id = ?').bind(userId).first(),
      db.prepare('SELECT id, parent_id, name, is_private FROM folders WHERE user_id = ? ORDER BY id').bind(userId).all(),
      db
        .prepare(
          `SELECT id, folder_id, file_id, file_unique_id, name, mime_type, size_bytes, media_type, created_at
           FROM files WHERE user_id = ? ORDER BY id LIMIT ?`,
        )
        .bind(userId, EXPORT_LIMIT + 1)
        .all(),
    ]);
    return json({
      version: 1,
      exported_at: Math.floor(Date.now() / 1000),
      user,
      folders: folders.results,
      files: files.results.slice(0, EXPORT_LIMIT),
      truncated: files.results.length > EXPORT_LIMIT,
    });
  }],
];

// ---------- Bot API download proxy (the bot token never leaves the Worker) ----------

export async function download({ request, env, ctx, token, timings, onTicket }) {
  const ticket = await verifyTicket(requireSecret(env, 'LINK_SECRET'), token, 'dl');
  await onTicket(ticket);
  // The ticket was issued after the lock check, so it carries that permission.
  const file = await timed(timings, 'db', ownFile(env.DB, ticket.u, ticket.f, true));
  const upstream = await telegramFile({
    request, ctx, timings, fileId: file.file_id, size: file.size_bytes, botToken: requireSecret(env, 'BOT_TOKEN'),
  });

  const mime = file.mime_type || 'application/octet-stream';
  // Uploaded HTML/SVG must never run on this origin.
  const inline = /^(image\/(jpeg|png|gif|webp)|video\/|audio\/|application\/pdf)/.test(mime);
  const headers = new Headers({
    'Content-Type': inline ? mime : 'application/octet-stream',
    'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(file.name)}`,
    'Content-Security-Policy': "sandbox; default-src 'none'",
    ...SECURITY_HEADERS,
    'Cache-Control': 'private, max-age=300',
    'Accept-Ranges': 'bytes',
    'Server-Timing': timings.join(', '),
  });
  for (const name of ['Content-Length', 'Content-Range']) {
    const value = upstream.headers.get(name);
    if (value) headers.set(name, value);
  }
  return new Response(request.method === 'HEAD' ? null : upstream.body, { status: upstream.status, headers });
}

// No database read: the signed ticket names the Telegram thumbnail itself.
export async function thumbnail({ request, env, ctx, token, timings, onTicket }) {
  const ticket = await verifyTicket(requireSecret(env, 'LINK_SECRET'), token, 'thumb');
  await onTicket(ticket);
  const upstream = await telegramFile({
    request, ctx, timings, fileId: ticket.f, size: 0, botToken: requireSecret(env, 'BOT_TOKEN'),
  });
  const maxAge = Math.max(0, Math.min(86400, ticket.exp - Math.floor(Date.now() / 1000)));
  return new Response(upstream.body, {
    headers: {
      'Content-Type': 'image/jpeg',
      'Content-Security-Policy': "sandbox; default-src 'none'",
      ...SECURITY_HEADERS,
      'Cache-Control': `private, max-age=${maxAge}, immutable`,
      'Server-Timing': timings.join(', '),
    },
  });
}

async function dispatch(request, env, url) {
  for (const [method, pattern, handler] of routes) {
    const match = request.method === method && url.pathname.match(pattern);
    if (match) {
      return handler({ request, env, url, db: env.DB, query: url.searchParams, params: match.slice(1) });
    }
  }
  throw new HttpError(404, 'not_found');
}

export const restApi = dispatch;

// In-process call for the bot and the Mini App: same validation and lock rules as REST,
// without HTTP or the API key. Failures throw HttpError.
export async function store(env, origin, method, path, { query = {}, body } = {}) {
  const url = new URL(path, origin);
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== null && value !== '') url.searchParams.set(key, value);
  }
  const request = new Request(url, { method, body: body ? JSON.stringify(body) : undefined });
  const response = await dispatch(request, env, url);
  return response.json();
}
