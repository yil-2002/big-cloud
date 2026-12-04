// Minimal Bot API client. The token lives only in the Worker secret BOT_TOKEN.
export class BotApiError extends Error {
  constructor(method, code, description) {
    super(`${method}: ${code} ${description}`);
    this.code = code;
  }
}

export function botApi(token) {
  return async function api(method, params = {}) {
    const multipart = params instanceof FormData;
    const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: 'POST',
      headers: multipart ? {} : { 'Content-Type': 'application/json' },
      body: multipart ? params : JSON.stringify(params),
    });
    const data = await res.json();
    if (!data.ok) throw new BotApiError(method, data.error_code, data.description);
    return data.result;
  };
}
