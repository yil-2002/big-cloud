// Starts the real Worker in Miniflare with the schema applied.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { Miniflare, Response, convertV4MiniflareOptions } from 'miniflare';

const path = (p) => fileURLToPath(new URL(p, import.meta.url));

// D1.prepare takes one statement; a trigger body holds several semicolons.
export function statements(sql) {
  const out = [];
  let current = '';
  for (const part of sql.split('\n').filter((l) => !l.trim().startsWith('--')).join('\n').split(';')) {
    current += part;
    if (/\bBEGIN\b/.test(current) && !/\bEND\s*$/.test(current)) current += ';';
    else {
      if (current.trim()) out.push(current.trim());
      current = '';
    }
  }
  return out;
}

export async function startWorker({ telegram, outbound, webhookLimit = 1000 }) {
  const bundle = await build({ entryPoints: [path('../src/index.js')], bundle: true, format: 'esm', write: false });
  const mf = new Miniflare(convertV4MiniflareOptions({
    modules: true,
    script: bundle.outputFiles[0].text,
    compatibilityDate: '2026-11-01',
    d1Databases: ['DB'],
    ratelimits: {
      RL_APP: { namespace_id: '1', simple: { limit: 60, period: 60 } },
      RL_DL: { namespace_id: '2', simple: { limit: 30, period: 60 } },
      RL_WEBHOOK: { namespace_id: '3', simple: { limit: webhookLimit, period: 10 } },
    },
    bindings: {
      API_KEY: 'test-api-key-0123456789abcdef',
      LINK_SECRET: 'test-link-secret-0123456789abcdef',
      WEBHOOK_SECRET: 'test-webhook-secret-0123456789abcdef',
      BOT_TOKEN: '000000:synthetic-token-for-tests',
      BRIDGE_URL: 'https://bridge.example/api/',
    },
    outboundService: outbound || (async (request) => new Response(JSON.stringify(await telegram(request)))),
  }));
  const db = await mf.getD1Database('DB');
  const schema = readFileSync(path('../schema.sql'), 'utf8');
  // Twice: the schema is re-applied to the live database on updates.
  for (const sql of [...statements(schema), ...statements(schema)]) await db.prepare(sql).run();
  return { mf, db };
}
