// Telegram updates received on /webhook.
import { createProLink, isProInvoice, resendFile, sendExport } from './actions.js';
import { HttpError } from './api.js';
import { extractMedia, formatSize } from './media.js';

const say = (ctx, chatId, text, extra = {}) => ctx.api('sendMessage', { chat_id: chatId, text, ...extra });

export async function handleUpdate(ctx, update) {
  if (update.pre_checkout_query) return preCheckout(ctx, update.pre_checkout_query);
  if (update.callback_query) return callback(ctx, update.callback_query);
  if (update.message) return message(ctx, update.message);
}

async function message(ctx, msg) {
  const userId = msg.from?.id;
  if (!userId || msg.chat.type !== 'private') return;
  if (msg.successful_payment) return paid(ctx, userId, msg.successful_payment);

  const media = extractMedia(msg);
  if (media) return save(ctx, userId, msg, media);

  const [command, ...rest] = (msg.text || '').trim().split(/\s+/);
  if (command === '/start') return start(ctx, userId);
  if (command === '/search') return search(ctx, userId, rest.join(' ').slice(0, 100));
  if (command === '/export') return sendExport(ctx, userId);
  if (command === '/pro') {
    return say(ctx, userId, 'HugeCloud Pro — to‘lov Telegram Stars orqali.', {
      reply_markup: { inline_keyboard: [[{ text: '⭐ Sotib olish', url: await createProLink(ctx, userId) }]] },
    });
  }
  if (command === '/paysupport') {
    return say(ctx, userId, 'To‘lov bo‘yicha savolingizni shu chatga yozing: to‘lov sanasi va summasini ko‘rsating.');
  }
  return say(ctx, userId, 'Fayl yuboring yoki forward qiling — men uni saqlayman.\n/search <nom> · /export · /pro');
}

async function start(ctx, userId) {
  await ctx.d1('POST', '/users/upsert', { body: { telegram_id: userId } });
  return say(ctx, userId, '☁️ HugeCloud. Fayl yuboring — u turiga qarab papkaga saqlanadi.', {
    reply_markup: { inline_keyboard: [[{ text: '📂 Mini App', web_app: { url: `${ctx.origin}/` } }]] },
  });
}

async function save(ctx, userId, msg, media) {
  const result = await ctx.d1('POST', '/files', {
    body: { ...media, user_id: userId, chat_id: msg.chat.id, message_id: msg.message_id },
  });
  const where = result.folder ? ` → ${result.folder.is_private ? '🔒 maxfiy papka' : result.folder.name}` : '';
  const head = result.duplicate ? 'ℹ️ Bu fayl allaqachon saqlangan' : '✅ Saqlandi';
  // The original message is what the 20 MB+ bridge reads, so it must stay in the chat.
  const note = media.size_bytes > 20 * 1024 * 1024 ? '\nKatta fayl: asl xabarni chatdan o‘chirmang.' : '';
  return say(ctx, userId, `${head}${where} (${formatSize(media.size_bytes)})${note}`, {
    reply_parameters: { message_id: msg.message_id },
  });
}

async function search(ctx, userId, q) {
  if (!q) return say(ctx, userId, 'Qidirish: /search <fayl nomi>');
  const { files } = await ctx.d1('GET', '/files/search', { query: { user_id: userId, q } });
  if (!files.length) return say(ctx, userId, 'Hech narsa topilmadi.');
  return say(ctx, userId, `Topildi: ${files.length}`, {
    reply_markup: {
      inline_keyboard: files.slice(0, 10).map((f) => [
        { text: `${f.name.slice(0, 40)} · ${formatSize(f.size_bytes)}`, callback_data: `open:${f.id}` },
      ]),
    },
  });
}

// A failure here throws, the webhook answers 500 and Telegram delivers the receipt
// again; recording is idempotent, so a paid user cannot be lost.
async function paid(ctx, userId, payment) {
  if (!isProInvoice(userId, payment.currency, payment.total_amount, payment.invoice_payload)) {
    console.error('unexpected payment payload');
    return;
  }
  await ctx.d1('POST', '/payments', {
    body: { user_id: userId, charge_id: payment.telegram_payment_charge_id, amount: payment.total_amount },
  });
  return say(ctx, userId, '⭐ Rahmat! HugeCloud Pro faollashtirildi.');
}

// Telegram waits at most 10 seconds for this answer.
function preCheckout(ctx, query) {
  const ok = isProInvoice(query.from.id, query.currency, query.total_amount, query.invoice_payload);
  return ctx.api('answerPreCheckoutQuery', {
    pre_checkout_query_id: query.id,
    ok,
    ...(ok ? {} : { error_message: 'To‘lov ma’lumoti mos kelmadi. /pro ni qayta bosing.' }),
  });
}

async function callback(ctx, query) {
  const match = /^open:(\d+)$/.exec(query.data || '');
  let text;
  if (match) {
    try {
      await resendFile(ctx, query.from.id, match[1]);
    } catch (error) {
      if (!(error instanceof HttpError)) throw error;
      text = error.code === 'folder_locked' ? 'Maxfiy papka: Mini App orqali oching.' : 'Fayl ochilmadi.';
    }
  }
  return ctx.api('answerCallbackQuery', { callback_query_id: query.id, ...(text ? { text } : {}) });
}
