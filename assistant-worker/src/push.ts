/**
 * Bark 推播（只推「AI 送來待確認的帳」）
 *
 * 金鑰與加密都不在這裡：只放在金魚腦（lazytodo-muse）的 Worker，各 App 共用。
 * 這支 Worker 透過 service binding（env.PUSH → lazytodo-muse 的 PushHub）把要推的內容交給它。
 * 沒綁（env.PUSH 不存在）時什麼都不推，送待確認照常成功；推播失敗也不影響送待確認。
 *
 * 推什麼：
 *   - new：imbroke_propose 送進至少一筆待確認的當下（同一次呼叫合併成一則）。
 *   - remind：待確認放了 12 小時還沒處理，催一次（同一筆只催一次；台灣 0–8 點不催；超過 36 小時的不催）。
 * 防重複：imbroke_push_log 的主鍵擋住（new:<該批第一筆 id>、remind:<每筆 id>）。帳本完全不碰。
 */
import type { D1Like, InboxItem } from './inbox';

export const PUSH = {
  app: 'imbroke',
  open: 'imbrokeaf://pending',
  /** 同一個 id 新的蓋掉舊的：通知中心只留最新一則「等你確認」。 */
  id: 'imbroke-pending',
  remindAfterMs: 12 * 3600_000,
  remindWithinMs: 36 * 3600_000,
} as const;

export interface PushMsg {
  app: string;
  title: string;
  body: string;
  open: string;
  id: string;
  urgent?: boolean;
}

export interface PushHub {
  notify(msg: PushMsg): Promise<{ status?: string; ok?: boolean; message?: string } | undefined>;
}

export type PushResult = { sent: true; status?: string } | { skipped: string } | { error: string };

const money = (n: number) => `$${n.toLocaleString('en-US')}`;

/** 「便當 $80、捷運 $20 等 5 筆」：最多列 3 筆。 */
export function describeItems(items: Pick<InboxItem, 'item' | 'amount' | 'kind'>[]): string {
  const head = items.slice(0, 3).map((i) => `${i.kind === 'income' ? '收入 ' : ''}${i.item} ${money(i.amount)}`);
  return items.length > 3 ? `${head.join('、')} 等 ${items.length} 筆` : head.join('、');
}

/**
 * 金魚腦 PushHub.notify 的格式（lazy-todo-ios HANDOFF「其他 App 怎麼接」）：
 * 大標題、圖示、分組由 PushHub 依 app＝imbroke 自動帶（ImbrokeAF），這裡不用給。
 * title＝副標題（這則要講什麼），body＝細節。
 */
export function buildPush(
  kind: 'new' | 'remind',
  items: (Pick<InboxItem, 'item' | 'amount' | 'kind'> & Partial<Pick<InboxItem, 'source' | 'account'>>)[],
): PushMsg {
  const what = describeItems(items);
  if (kind === 'new' && items.length > 0 && items.every((i) => i.source === 'reconcile' && i.account === 'bank')) {
    return { app: PUSH.app, title: `對帳找到 ${items.length} 筆要補`, body: `${what}，打開 App 會自動補上。`, open: PUSH.open, id: PUSH.id };
  }
  return kind === 'remind'
    ? { app: PUSH.app, title: `還有 ${items.length} 筆帳沒確認`, body: `AI 12 小時前送來的帳（${what}）還沒確認，點這裡打開。`, open: PUSH.open, id: PUSH.id }
    : { app: PUSH.app, title: `AI 送來 ${items.length} 筆待確認`, body: `${what}，點這裡確認後才會入帳。`, open: PUSH.open, id: PUSH.id };
}

/** 交給 PushHub 送出。PushHub.notify 不丟例外，但保險起見還是包起來。 */
export async function sendPush(hub: PushHub | undefined, msg: PushMsg): Promise<PushResult> {
  if (!hub || typeof hub.notify !== 'function') return { skipped: 'no-binding' };
  try {
    const r = await hub.notify(msg);
    if (r?.ok) return { sent: true, status: r.status };
    return { error: `${r?.status || 'failed'}: ${r?.message || ''}` };
  } catch (e) {
    return { error: String((e as Error)?.message || e) };
  }
}

export function isQuietHour(nowMs: number): boolean {
  return new Date(nowMs + 8 * 3600_000).getUTCHours() < 8; // 台灣 0–8 點
}

export function pushLog(db: D1Like) {
  let ready = false;
  const ensure = async () => {
    if (ready) return;
    await db
      .prepare(
        `CREATE TABLE IF NOT EXISTS imbroke_push_log (
          key TEXT PRIMARY KEY, kind TEXT NOT NULL, sent_at INTEGER NOT NULL, ok INTEGER NOT NULL DEFAULT 0
        )`,
      )
      .bind()
      .run();
    ready = true;
  };
  return {
    /** 先佔位：同一個 key 只會成功佔一次。 */
    async claim(key: string, kind: string, nowMs: number): Promise<boolean> {
      await ensure();
      const r = (await db
        .prepare(`INSERT OR IGNORE INTO imbroke_push_log (key, kind, sent_at) VALUES (?, ?, ?)`)
        .bind(key, kind, nowMs)
        .run()) as { meta?: { changes?: number } };
      return (r?.meta?.changes ?? 0) === 1;
    },
    async markOk(keys: string[]): Promise<void> {
      await ensure();
      for (const k of keys) await db.prepare(`UPDATE imbroke_push_log SET ok = 1 WHERE key = ?`).bind(k).run();
    },
  };
}

/** imbroke_propose 送進新的待確認之後呼叫。 */
export async function notifyQueued(db: D1Like, hub: PushHub | undefined, queued: InboxItem[], nowMs = Date.now()): Promise<PushResult> {
  if (queued.length === 0) return { skipped: 'nothing-queued' };
  if (!hub) return { skipped: 'no-binding' };
  try {
    const log = pushLog(db);
    const key = `new:${queued[0].id}`;
    if (!(await log.claim(key, 'new', nowMs))) return { skipped: 'already' };
    const r = await sendPush(hub, buildPush('new', queued));
    if ('sent' in r) await log.markOk([key]);
    else console.error(`imbroke push new failed: ${'error' in r ? r.error : r.skipped}`);
    return r;
  } catch (e) {
    console.error(`imbroke push new failed: ${(e as Error)?.message || e}`);
    return { error: String((e as Error)?.message || e) };
  }
}

/** 定時（每小時）：放了 12～36 小時還沒處理的待確認，合併成一則催一次。 */
export async function remindPending(
  db: D1Like,
  hub: PushHub | undefined,
  pending: InboxItem[],
  nowMs = Date.now(),
): Promise<{ reminded: number; result?: PushResult; skipped?: string }> {
  if (!hub) return { reminded: 0, skipped: 'no-binding' };
  if (isQuietHour(nowMs)) return { reminded: 0, skipped: 'quiet' };
  const due = pending.filter((i) => {
    const t = Date.parse(i.createdAt);
    return i.status === 'pending' && t <= nowMs - PUSH.remindAfterMs && t > nowMs - PUSH.remindWithinMs;
  });
  if (due.length === 0) return { reminded: 0 };
  const log = pushLog(db);
  const claimed: InboxItem[] = [];
  for (const i of due) if (await log.claim(`remind:${i.id}`, 'remind', nowMs)) claimed.push(i);
  if (claimed.length === 0) return { reminded: 0, skipped: 'already' };
  const r = await sendPush(hub, buildPush('remind', claimed));
  if ('sent' in r) await log.markOk(claimed.map((i) => `remind:${i.id}`));
  else console.error(`imbroke push remind failed: ${'error' in r ? r.error : r.skipped}`);
  return { reminded: 'sent' in r ? claimed.length : 0, result: r };
}
