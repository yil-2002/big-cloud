// Points the live bot at the deployed Worker: BOT_TOKEN secret, webhook, menu button.
// Reads ../.env (BOT_TOKEN) and .env.deploy (D1_API_URL, WEBHOOK_SECRET); prints no secrets.
//   node scripts/connect-telegram.js
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const load = (file) =>
  Object.fromEntries(
    readFileSync(`${root}/${file}`, 'utf8')
      .split('\n')
      .filter((line) => /^[A-Z0-9_]+=/.test(line))
      .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1).trim().replace(/^["']|["']$/g, '')]),
  );
const { BOT_TOKEN: token } = load('../.env');
const { D1_API_URL: base, WEBHOOK_SECRET: secret } = load('.env.deploy');
if (!token || !base || !secret) throw new Error('missing BOT_TOKEN, D1_API_URL or WEBHOOK_SECRET');

async function api(method, params = {}) {
  const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  }).catch(() => {
    throw new Error(`${method}: network error`); // the original error could contain the URL
  });
  const data = await res.json();
  if (!data.ok) throw new Error(`${method}: ${data.error_code} ${data.description}`);
  return data.result;
}

const SHORT_DESCRIPTION = '☁️ Fayllaringiz Telegramda tartibli: video, rasm, hujjat, audio. Qidiruv va zaxira bilan.';
const DESCRIPTION = [
  '☁️ HugeCloud — Telegramdagi shaxsiy fayl omboringiz.',
  '',
  '📥 Video, rasm, hujjat yoki audio yuboring — turiga qarab papkaga ajraladi.',
  '🔎 Nomi bo‘yicha tez qidiring.',
  '📂 Mini App’da ko‘ring va chatga qayta yuboring.',
  '🔒 Maxfiy papkani Face ID / Touch ID bilan yoping.',
  '⬇️ Fayllar ro‘yxatini .json zaxira qilib oling.',
  '',
  'Boshlash uchun /start',
].join('\n');
const COMMANDS = [
  { command: 'start', description: 'Boshlash' },
  { command: 'search', description: 'Fayl qidirish' },
  { command: 'export', description: 'Ro‘yxat zaxirasi (.json)' },
];

try {
  const me = await api('getMe');
  console.log(`bot: @${me.username}`);
  const before = await api('getWebhookInfo');
  const menu = await api('getChatMenuButton');
  console.log(`before: webhook=${before.url || '<none>'} menu=${menu.web_app?.url || menu.type}`);

  execFileSync('npx', ['wrangler', 'secret', 'put', 'BOT_TOKEN'], {
    cwd: root, input: token, env: { ...process.env, CI: '1' }, stdio: ['pipe', 'ignore', 'inherit'],
  });
  console.log('secret BOT_TOKEN uploaded');

  await api('setWebhook', {
    url: `${base}/webhook`, secret_token: secret, allowed_updates: ['message', 'callback_query', 'pre_checkout_query'],
  });
  await api('setChatMenuButton', { menu_button: { type: 'web_app', text: 'Bulut', web_app: { url: `${base}/` } } });
  // Public profile. The old bot also set per-language texts; clearing them lets
  // every user see the same Uzbek default.
  await api('setMyShortDescription', { short_description: SHORT_DESCRIPTION });
  await api('setMyDescription', { description: DESCRIPTION });
  for (const language_code of ['uz', 'ru', 'en']) {
    await api('setMyShortDescription', { language_code, short_description: '' });
    await api('setMyDescription', { language_code, description: '' });
  }
  await api('setMyCommands', { commands: COMMANDS });
  console.log(`profile: commands=${(await api('getMyCommands')).map((c) => c.command).join(',')}`);

  const info = await api('getWebhookInfo');
  console.log(`webhook: ${info.url} pending=${info.pending_update_count} last_error=${info.last_error_message || 'none'}`);
  console.log(`menu: ${(await api('getChatMenuButton')).web_app?.url}`);
  const health = await fetch(`${base}/health`);
  console.log(`health: ${health.status}`);
} catch (error) {
  console.error(error.message);
  process.exit(1);
}
