// Pure helpers: what a Telegram message carries and how to send it back.

const EXTENSION = { photo: 'jpg', video: 'mp4', document: 'bin', audio: 'mp3', voice: 'ogg', video_note: 'mp4', animation: 'mp4' };
const DEFAULT_MIME = { photo: 'image/jpeg', video: 'video/mp4', voice: 'audio/ogg', video_note: 'video/mp4', animation: 'video/mp4' };

// `animation` goes first: such messages also carry a `document` field.
const FIELDS = ['animation', 'video', 'photo', 'audio', 'voice', 'video_note', 'document'];

export function extractMedia(message) {
  const type = FIELDS.find((field) => message[field]);
  if (!type) return null;
  const item = type === 'photo' ? message.photo[message.photo.length - 1] : message[type];
  const name = item.file_name || `${type}_${message.date}_${message.message_id}.${EXTENSION[type]}`;
  // A photo comes in several sizes: take the first one wide enough for a grid card.
  const thumb = type === 'photo'
    ? (message.photo.find((p) => p.width >= 320) || item)
    : (item.thumbnail || item.thumb);
  return {
    ...(thumb?.file_id ? { thumb_file_id: thumb.file_id } : {}),
    media_type: type,
    file_id: item.file_id,
    file_unique_id: item.file_unique_id,
    name: name.slice(0, 512),
    mime_type: item.mime_type || DEFAULT_MIME[type] || null,
    size_bytes: item.file_size || 0,
  };
}

const SENDERS = {
  photo: 'sendPhoto', video: 'sendVideo', document: 'sendDocument', audio: 'sendAudio',
  voice: 'sendVoice', video_note: 'sendVideoNote', animation: 'sendAnimation',
};

// Re-sending by file_id has no size limit.
export function resendCall(chatId, file) {
  return [SENDERS[file.media_type] || 'sendDocument', { chat_id: chatId, [SENDERS[file.media_type] ? file.media_type : 'document']: file.file_id }];
}

export function formatSize(bytes) {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}
