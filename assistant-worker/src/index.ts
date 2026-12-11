/**
 * ImbrokeAF 助理 Worker（第 1 期：唯讀查詢）
 *
 * - 只對 D1 ledger_snapshot 下 SELECT；沒有任何寫入。不使用帳本 Worker 的 loadLedger（那個會寫回）。
 * - 只認自己的 AI_TOKEN；不讀、不需要帳本 Worker 的 INGEST_TOKEN。
 * - MCP 端點：POST /mcp（Authorization: Bearer <AI_TOKEN>，或網址 ?token=<AI_TOKEN>）。
 */
import { handleRpc } from './mcp';
import { openSnapshot } from './tools';

export interface Env {
  DB: {
    prepare(query: string): {
      bind(...values: unknown[]): {
        first<T = Record<string, unknown>>(): Promise<T | null>;
      };
    };
  };
  AI_TOKEN?: string;
}

const JSON_HEADERS = { 'Content-Type': 'application/json; charset=utf-8' };

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });
}

/** 定時間比較，避免靠回應時間猜密語。 */
export function safeEqual(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const x = enc.encode(a);
  const y = enc.encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

/** 沒設密語就一律拒絕（fail closed）。 */
export function isAuthorized(req: Request, url: URL, env: Env): boolean {
  const token = env.AI_TOKEN;
  if (!token || token.length < 16) return false;
  const given =
    req.headers.get('Authorization')?.replace(/^Bearer\s+/i, '') ?? url.searchParams.get('token') ?? '';
  return safeEqual(given, token);
}

async function loadSnapshot(env: Env) {
  const row = await env.DB.prepare(`SELECT data_json, updated_at FROM ledger_snapshot WHERE id = ?`)
    .bind('default')
    .first<{ data_json: string; updated_at: string }>();
  return openSnapshot(row?.data_json ?? null, row?.updated_at ?? null);
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname === '/' || url.pathname === '/health') return json({ ok: true, service: 'imbroke-assistant' });
    if (url.pathname !== '/mcp') return json({ error: 'not found' }, 404);
    if (!isAuthorized(req, url, env)) return json({ error: 'unauthorized' }, 401);
    if (req.method === 'GET' || req.method === 'DELETE') return new Response(null, { status: 405 });
    if (req.method !== 'POST') return json({ error: 'method not allowed' }, 405);

    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, 400);
    }
    const now = new Date().toISOString();
    const loader = () => loadSnapshot(env);
    const msgs = Array.isArray(body) ? body : [body];
    const results = (await Promise.all(msgs.map((m) => handleRpc(m as any, loader, now)))).filter((r) => r !== null);
    if (results.length === 0) return new Response(null, { status: 202 });
    return json(Array.isArray(body) ? results : results[0]);
  },
};
