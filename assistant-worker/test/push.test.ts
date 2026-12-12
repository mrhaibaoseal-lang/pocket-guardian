import { describe, expect, it } from 'vitest';
import { handleRpc } from '../src/mcp';
import type { InboxItem, InboxStatus, InboxStore } from '../src/inbox';
import { buildPush, describeItems, isQuietHour, notifyQueued, PUSH, remindPending } from '../src/push';
import type { PushMsg } from '../src/push';
import { runScheduled } from '../src/index';
import type { Env } from '../src/index';

/** 只認 imbroke_push_log 的假 D1（主鍵擋重複）。 */
function fakeDb() {
  const log = new Map<string, { ok: number }>();
  const sql: string[] = [];
  return {
    log,
    sql,
    prepare(q: string) {
      sql.push(q);
      return {
        bind: (...v: unknown[]) => ({
          first: async () => null,
          all: async () => ({ results: [] }),
          run: async () => {
            if (/INSERT OR IGNORE INTO imbroke_push_log/.test(q)) {
              if (log.has(String(v[0]))) return { meta: { changes: 0 } };
              log.set(String(v[0]), { ok: 0 });
              return { meta: { changes: 1 } };
            }
            if (/UPDATE imbroke_push_log SET ok = 1/.test(q)) log.get(String(v[0]))!.ok = 1;
            return { meta: { changes: 1 } };
          },
        }),
      };
    },
  };
}
function fakeHub(status = 'sent') {
  const sent: PushMsg[] = [];
  return { sent, notify: async (m: PushMsg) => { sent.push(m); return { status, ok: status === 'sent', message: '' }; } };
}
const T0 = Date.parse('2026-12-11T23:00:00.000Z'); // 台北 12/12 07:00（+12 小時＝19:00，不在勿擾時段）
let k = 0;
const item = (p: Partial<InboxItem> = {}): InboxItem => ({
  id: `ai-${++k}`, createdAt: new Date(T0).toISOString(), status: 'pending', kind: 'expense', account: 'cash', amount: 80,
  item: '便當', category: '餐飲', occurredAt: new Date(T0).toISOString(), source: 'verbal', note: null, resolvedAt: null, txId: null, ...p,
});

describe('Bark 推播（經金魚腦 PushHub）', () => {
  it('格式：app＝imbroke、點了開 imbrokeaf://pending、同 id 蓋掉舊的', () => {
    const m = buildPush('new', [item(), item({ item: '捷運', amount: 20 }), item({ kind: 'income', item: '轉入', amount: 540 }), item()]);
    expect(m).toMatchObject({ app: 'imbroke', open: 'imbrokeaf://pending', id: 'imbroke-pending', title: 'AI 送來 4 筆待確認' });
    expect(m.body).toContain('便當 $80、捷運 $20、收入 轉入 $540 等 4 筆');
    expect(m.title.length).toBeLessThanOrEqual(60);
    expect(buildPush('remind', [item()]).title).toBe('還有 1 筆帳沒確認');
    expect(describeItems([item({ amount: 1200 })])).toBe('便當 $1,200');
  });

  it('送進新的就推一則；同一批不重推；沒綁或推失敗都不丟例外', async () => {
    const db = fakeDb(); const hub = fakeHub();
    const batch = [item(), item()];
    expect(await notifyQueued(db, hub, batch, T0)).toMatchObject({ sent: true });
    expect(await notifyQueued(db, hub, batch, T0)).toEqual({ skipped: 'already' });
    expect(hub.sent).toHaveLength(1);
    expect(db.log.get(`new:${batch[0].id}`)!.ok).toBe(1);
    expect(await notifyQueued(db, undefined, [item()], T0)).toEqual({ skipped: 'no-binding' });
    expect(await notifyQueued(db, { notify: async () => { throw new Error('down'); } }, [item()], T0)).toHaveProperty('error');
    expect(await notifyQueued(db, fakeHub('limited'), [item()], T0)).toHaveProperty('error');
    expect(await notifyQueued(db, hub, [], T0)).toEqual({ skipped: 'nothing-queued' });
  });

  it('12 小時沒處理催一次，合併成一則；同一筆只催一次；36 小時以上、已確認、半夜都不催', async () => {
    const db = fakeDb(); const hub = fakeHub();
    const now = T0 + PUSH.remindAfterMs + 60_000;
    const list = [
      item(), item(),
      item({ createdAt: new Date(now - 3600_000).toISOString() }), // 太新
      item({ createdAt: new Date(now - PUSH.remindWithinMs - 60_000).toISOString() }), // 太舊
      item({ status: 'confirmed' as InboxStatus }),
    ];
    const r = await remindPending(db, hub, list, now);
    expect(r.reminded).toBe(2);
    expect(hub.sent[0]).toMatchObject({ title: '還有 2 筆帳沒確認', open: 'imbrokeaf://pending' });
    expect((await remindPending(db, hub, list, now + 3600_000)).reminded).toBe(0);
    expect(hub.sent).toHaveLength(1);
    const night = Date.parse('2026-12-12T18:30:00.000Z'); // 台北 02:30
    expect(isQuietHour(night)).toBe(true);
    expect(await remindPending(db, hub, [item({ createdAt: new Date(night - PUSH.remindAfterMs - 1).toISOString() })], night)).toMatchObject({ skipped: 'quiet' });
  });

  it('imbroke_propose 送出後推播，回報 push；重複的（沒有新送進）不推', async () => {
    const rows: InboxItem[] = [];
    const store: InboxStore = {
      async list(st, limit) { return rows.filter((r) => st.includes(r.status)).slice(0, limit); },
      async get(id) { return rows.find((r) => r.id === id) ?? null; },
      async insert(i) { rows.push(i); },
      async findRecentDuplicate() { return rows[0] ?? null; },
      async resolvePending() { return false; },
      async countPending() { return rows.length; },
    };
    const db = fakeDb(); const hub = fakeHub();
    const deps = { loadSnapshot: async () => { throw new Error('不該讀帳本'); }, inbox: store, afterQueued: (q: InboxItem[]) => notifyQueued(db, hub, q, T0) };
    const call = async () => JSON.parse(((await handleRpc({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'imbroke_propose', arguments: { items: [{ kind: 'expense', amount: 80, item: '便當' }] } } }, deps as any, '2026-12-12T04:00:00.000Z')) as any).result.content[0].text);
    const first = await call();
    expect(first.push).toMatchObject({ sent: true });
    expect(first.note).toContain('已推播');
    expect(hub.sent).toHaveLength(1);
    const again = await call();
    expect(again.results[0].result).toBe('duplicate_ignored');
    expect(again.push).toBeUndefined();
    expect(hub.sent).toHaveLength(1);
  });

  it('排程：沒綁 PUSH 什麼都不做', async () => {
    expect(await runScheduled({ DB: fakeDb() } as unknown as Env, T0)).toMatchObject({ skipped: 'no-binding' });
  });
});
