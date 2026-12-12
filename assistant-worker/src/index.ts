/**
 * ImbrokeAF 助理 Worker
 *
 * - 帳本（D1 ledger_snapshot）永遠只 SELECT；不使用帳本 Worker 的 loadLedger（那個會寫回）。
 * - 唯一會寫的表是自己的 ai_inbox（AI 送來、等使用者在 App 確認的帳）。
 * - 兩把各自獨立的密語，都不是帳本 Worker 的 INGEST_TOKEN：
 *     AI_TOKEN  → POST /mcp          （AI：查帳、對帳、送待確認、查／取消待確認）
 *     APP_TOKEN → GET  /app/inbox    （App：讀待確認）
 *                 POST /app/resolve  （App：回報已確認／已拒絕）
 *   AI_TOKEN 碰不到 /app，APP_TOKEN 碰不到 /mcp。
 */
import { d1InboxStore } from './inbox';
import type { D1Like, InboxStore } from './inbox';
import { handleRpc } from './mcp';
import { openSnapshot } from './tools';
import { notifyQueued, remindPending } from './push';
import type { PushHub } from './push';

export interface Env {
  DB: D1Like;
  AI_TOKEN?: string;
  APP_TOKEN?: string;
  /** service binding → 金魚腦 lazytodo-muse 的 PushHub（Bark 金鑰與加密都在那邊）。沒綁就不推。 */
  PUSH?: PushHub;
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

function given(req: Request, url: URL): string {
  return (
    req.headers.get('Authorization')?.replace(/^Bearer\s+/i, '') ??
    req.headers.get('X-App-Token') ??
    url.searchParams.get('token') ??
    ''
  );
}

function checkToken(req: Request, url: URL, token: string | undefined, other: string | undefined): boolean {
  // 沒設、太短、或兩把一樣一律拒絕（fail closed）。
  if (!token || token.length < 16 || token === other) return false;
  return safeEqual(given(req, url), token);
}

export const isAuthorized = (req: Request, url: URL, env: Env) => checkToken(req, url, env.AI_TOKEN, env.APP_TOKEN);
export const isAppAuthorized = (req: Request, url: URL, env: Env) => checkToken(req, url, env.APP_TOKEN, env.AI_TOKEN);

async function loadSnapshot(env: Env) {
  const row = await env.DB.prepare(`SELECT data_json, updated_at FROM ledger_snapshot WHERE id = ?`)
    .bind('default')
    .first<{ data_json: string; updated_at: string }>();
  return openSnapshot(row?.data_json ?? null, row?.updated_at ?? null);
}

export async function handleApp(req: Request, url: URL, store: InboxStore, now: string): Promise<Response> {
  if (url.pathname === '/app/inbox' && req.method === 'GET') {
    return json({ ok: true, items: await store.list(['pending'], 100) });
  }
  if (url.pathname === '/app/resolve' && req.method === 'POST') {
    let b: { id?: string; status?: string; txId?: string | null };
    try {
      b = (await req.json()) as typeof b;
    } catch {
      return json({ ok: false, error: 'bad json' }, 400);
    }
    if (!b.id || (b.status !== 'confirmed' && b.status !== 'rejected')) return json({ ok: false, error: 'id 與 status 必填' }, 400);
    const item = await store.get(b.id);
    if (!item) return json({ ok: false, error: 'not found' }, 404);
    if (item.status === b.status) return json({ ok: true, status: item.status, already: true });
    const changed = await store.resolvePending(b.id, b.status, now, b.status === 'confirmed' ? (b.txId ?? null) : null);
    if (!changed) return json({ ok: false, error: `目前狀態是 ${item.status}`, status: item.status }, 409);
    return json({ ok: true, status: b.status });
  }
  return json({ error: 'not found' }, 404);
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname === '/' || url.pathname === '/health') return json({ ok: true, service: 'imbroke-assistant' });
    const store = d1InboxStore(env.DB);
    const now = new Date().toISOString();

    if (url.pathname.startsWith('/app/')) {
      if (!isAppAuthorized(req, url, env)) return json({ error: 'unauthorized' }, 401);
      return handleApp(req, url, store, now);
    }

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
    const deps = {
      loadSnapshot: () => loadSnapshot(env),
      inbox: store,
      afterQueued: (items: Parameters<typeof notifyQueued>[2]) => notifyQueued(env.DB, env.PUSH, items),
    };
    const msgs = Array.isArray(body) ? body : [body];
    const results = (await Promise.all(msgs.map((m) => handleRpc(m as never, deps, now)))).filter((r) => r !== null);
    if (results.length === 0) return new Response(null, { status: 202 });
    return json(Array.isArray(body) ? results : results[0]);
  },

  /** 每小時：待確認放了 12 小時還沒處理就推播催一次（src/push.ts）。 */
  async scheduled(_event: unknown, env: Env, ctx: { waitUntil(p: Promise<unknown>): void }): Promise<void> {
    ctx.waitUntil(runScheduled(env));
  },
};

export async function runScheduled(env: Env, nowMs = Date.now()) {
  if (!env.PUSH) return { reminded: 0, skipped: 'no-binding' };
  try {
    const pending = await d1InboxStore(env.DB).list(['pending'], 100);
    return await remindPending(env.DB, env.PUSH, pending, nowMs);
  } catch (e) {
    console.error(`imbroke remind failed: ${(e as Error)?.message || e}`);
    return { reminded: 0, error: String((e as Error)?.message || e) };
  }
}
