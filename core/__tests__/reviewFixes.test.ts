import { describe, expect, it } from 'vitest';
import worker from '../../cloudflare-worker/src/index';
import {
  computeSafeToSpend,
  createManualExpense,
  emptyLedger,
  MemoryLedger,
  mergeLedgerData,
  scold,
  taipeiLocalToIso,
} from '..';
import type { LedgerData, Subscription } from '..';

const T = '2026-12-20T04:00:00.000Z';
const clone = <X>(x: X): X => JSON.parse(JSON.stringify(x)) as X;
const cash = (id: string, amount: number, at = T) =>
  createManualExpense({ id, amount, method: 'cash', merchant: id, occurredAt: at, now: at });
const sub = (patch: Partial<Subscription> = {}): Subscription => ({
  id: 's1', name: 'Claude', amount: 639, billingDay: 14, accountId: 'bank',
  isActive: true, autoPost: false, lastChargedMonth: null, ...patch,
});

describe('年份與金額', () => {
  it('1/1 收到「12/31」算去年，隔天日期與同年日期不受影響', () => {
    expect(taipeiLocalToIso('12/31 23:58', '2026-12-31T16:05:00.000Z')).toBe('2026-12-31T15:58:00.000Z');
    expect(taipeiLocalToIso('1/1 00:03', '2026-12-31T16:05:00.000Z')).toBe('2026-12-31T16:03:00.000Z');
    expect(taipeiLocalToIso('10/26 02:07', T)).toBe('2026-10-25T18:07:00.000Z');
  });

  it('真的 $2,026 轉帳不會被丟進回收桶', () => {
    const l = new MemoryLedger();
    l.ingest('efingo', { text: '台幣帳戶金額異動～提台幣2,026元\n交易時間:2026-12-20 11:31:52\n存提:提\n摘要:網路非約轉帳\n金額:台幣2,026元' }, T);
    const again = new MemoryLedger(clone(l.data)).data;
    expect(again.transactions[0]).toMatchObject({ amount: 2026, deletedAt: null });
    expect(again.events).toHaveLength(1);
  });

  it('只拍到轉帳頁下半部時，說明是沒拍到金額', () => {
    const r = new MemoryLedger().ingest('transfer_page', { text: '5G\n臺幣轉帳\n再轉一筆\n交易明細' }, T);
    expect(r.status).toBe('parse_failed');
    expect(r.reason).toContain('沒有拍到金額');
  });
});

describe('同步合併', () => {
  it('雲端補上的店名會帶回手機，手機自己改的分類保留', () => {
    const cloud = new MemoryLedger();
    cloud.ingest('efingo', { text: '簽帳金融卡消費 81元通知' }, T);
    const phone = clone(cloud.data);
    phone.transactions[0].category = '我的分類';
    cloud.ingest('wallet', { amount: '81', merchant: '7-ELEVEN' }, '2026-12-20T04:00:20.000Z');
    const { merged } = mergeLedgerData(phone, clone(cloud.data));
    expect(merged.transactions).toHaveLength(1);
    expect(merged.transactions[0]).toMatchObject({
      merchant: '7-ELEVEN', category: '我的分類', method: 'apple_pay', frontendSlot: 'apple_pay', bankSlot: 'efingo_push',
    });
  });

  it('在手機拆開的合併不會被雲端舊資料蓋回去', () => {
    const cloud = new MemoryLedger();
    cloud.ingest('wallet', { amount: '81', merchant: '7-ELEVEN' }, T);
    cloud.ingest('efingo', { text: '簽帳金融卡消費 81元通知' }, '2026-12-20T04:00:20.000Z');
    const phone = new MemoryLedger(clone(cloud.data));
    phone.split(phone.data.transactions[0].id, T);
    const { merged } = mergeLedgerData(phone.data, clone(cloud.data));
    expect(merged.transactions).toHaveLength(2);
    expect(merged.transactions.find((t) => t.merchant === '7-ELEVEN')?.bankSlot).toBeNull();
  });

  it('重裝後先記一筆再同步：雲端的預算、固定扣款、欠款都還在', () => {
    const cloud = new MemoryLedger();
    Object.assign(cloud.data.settings, { monthlyBudget: 9000, openingBank: 5000, hourlyWage: 200 });
    cloud.data.subscriptions.push(sub());
    cloud.addDebt({ personName: 'A', direction: 'owed_to_me', amount: 100, title: 'x' }, T);
    const phone = emptyLedger();
    Object.assign(phone.settings, { monthlyBudget: 0, safetyFloor: 0, hourlyWage: 250, bentoPrice: 0 });
    phone.transactions.push(cash('new', 50));
    const { merged } = mergeLedgerData(phone, clone(cloud.data), { adoptCloud: true });
    expect(merged.settings).toMatchObject({ monthlyBudget: 9000, openingBank: 5000, hourlyWage: 250 });
    expect([merged.subscriptions.length, merged.debts?.length, merged.transactions.length]).toEqual([1, 1, 1]);
    // 已經同步過的手機：刪掉的固定扣款不會復活
    expect(mergeLedgerData(phone, clone(cloud.data)).merged.subscriptions).toHaveLength(0);
  });
});

describe('欠款、固定扣款、回收桶', () => {
  it('撤銷還款會恢復欠款，還原又會結清，同步後也不變', () => {
    const l = new MemoryLedger();
    const d = l.addDebt({ personName: 'A', direction: 'owed_to_me', amount: 100, title: 'x' }, T);
    const tx = l.settleDebt(d.id, 60, 'bank', null, T)!.transaction!;
    const cloud = clone(l.data);
    l.remove(tx.id, T);
    expect(l.debts[0]).toMatchObject({ remainingAmount: 100, status: 'open' });
    expect(mergeLedgerData(l.data, cloud).merged.debts?.[0].remainingAmount).toBe(100);
    l.restore(tx.id);
    expect(l.debts[0].remainingAmount).toBe(40);
    l.restore(tx.id);
    expect(l.debts[0].remainingAmount).toBe(40);
  });

  it('自動入帳的固定扣款遇到通知只算一筆，之後同金額的消費照記', () => {
    const l = new MemoryLedger();
    l.data.subscriptions.push(sub({ autoPost: true, lastChargedMonth: '2026-11' }));
    l.chargeSubscriptions('2026-12-14T00:00:00.000Z');
    expect(l.ingest('efingo', { text: '簽帳金融卡消費 639元通知' }, '2026-12-14T03:00:00.000Z').status).toBe('merged');
    expect(l.data.transactions).toHaveLength(1);
    expect(l.ingest('efingo', { text: '簽帳金融卡消費 639元通知' }, '2026-12-14T05:00:00.000Z').status).toBe('new_tx');
  });

  it('回收桶只清掉超過 7 天的', () => {
    const l = new MemoryLedger();
    for (const id of ['old', 'recent', 'live']) l.upsert(cash(id, 10));
    l.remove('old', '2026-12-12T00:00:00.000Z');
    l.remove('recent', '2026-12-18T00:00:00.000Z');
    expect(l.purgeExpiredTrash(T)).toBe(1);
    expect(l.data.transactions.map((t) => t.id)).toEqual(['recent', 'live']);
  });
});

describe('預算', () => {
  it('超支顯示負數；罵醒我用預算算每日額度', () => {
    const l = new MemoryLedger();
    Object.assign(l.data.settings, { openingBank: 50000, monthlyBudget: 6000, safetyFloor: 0 });
    const now = '2026-12-02T04:00:00.000Z';
    expect(scold('耳機', 1000, 'data', l.data.settings, [], [], now)).toMatchObject({
      afterDailyAllowance: 166, headline: '系統判定：耳機 超過每日額度的 3 倍',
    });
    const over = computeSafeToSpend(l.data.settings, [cash('x', 7000, now)], [], now);
    expect(over.remainingMonthlyBudget).toBe(-1000);
  });
});

/* ---------------- Worker ---------------- */

type Row = { data_json: string; updated_at: string };
function fakeD1(row: Row | null = null) {
  const state = { row, writes: 0 };
  const DB = {
    prepare: (sql: string) => ({
      bind: (...a: unknown[]) => ({
        first: async () => (state.row ? { ...state.row } : null) as never,
        run: async () => {
          let changes = 0;
          if (sql.includes('INSERT INTO') && !state.row) {
            state.row = { data_json: a[1] as string, updated_at: a[2] as string };
            changes = 1;
          } else if (sql.startsWith('UPDATE') && state.row?.updated_at === a[3]) {
            state.row = { data_json: a[0] as string, updated_at: a[1] as string };
            changes = 1;
          }
          state.writes += changes;
          return { meta: { changes } };
        },
      }),
    }),
  };
  return { state, DB, ledger: () => JSON.parse(state.row!.data_json) as LedgerData };
}
const call = async (env: unknown, path: string, method = 'GET', body?: unknown) => {
  const res = await worker.fetch(
    new Request(`https://x${path}`, { method, body: body === undefined ? undefined : JSON.stringify(body) }),
    env as never,
  );
  return { status: res.status, json: (await res.json()) as Record<string, any> };
};
const spend = (n: number) => ({ text: `簽帳金融卡消費 ${n}元通知` });

describe('帳本 Worker', () => {
  it('等 AI 時別處寫入的帳不會被蓋掉', async () => {
    const db = fakeD1();
    let release: (v: unknown) => void = () => undefined;
    const env = { DB: db.DB, AI: { run: () => new Promise((r) => { release = r; }) } };
    await call({ DB: db.DB }, '/api/ingest', 'POST', spend(10));
    const slow = call(env, '/api/ingest', 'POST', { text: '交易成功\n轉帳給此帳號\n500' });
    await new Promise((r) => setTimeout(r, 20));
    const other = db.ledger();
    other.transactions.push(cash('from-app', 999));
    db.state.row = { data_json: JSON.stringify(other), updated_at: '2099-01-01T00:00:00.000Z' };
    release({ response: '{"kind":"transfer_out","amount":500}' });
    await slow;
    expect(db.ledger().transactions.map((t) => t.amount).sort((a, b) => a - b)).toEqual([10, 500, 999]);
  });

  it('兩個同時的寫入（不同機器）都留下來', async () => {
    const db = fakeD1();
    await call({ DB: db.DB }, '/api/ingest', 'POST', spend(1));
    let raced = false;
    const env = {
      DB: {
        prepare: (sql: string) => {
          if (sql.startsWith('UPDATE') && !raced) {
            raced = true;
            const l = db.ledger();
            l.transactions.push(cash('other', 77));
            db.state.row = { data_json: JSON.stringify(l), updated_at: '2099-01-01T00:00:00.000Z' };
          }
          return db.DB.prepare(sql);
        },
      },
    };
    await call(env, '/api/ingest', 'POST', spend(2));
    expect(db.ledger().transactions.map((t) => t.amount).sort((a, b) => a - b)).toEqual([1, 2, 77]);
  });

  it('資料損壞時回報錯誤，不用空帳本覆蓋', async () => {
    const db = fakeD1({ data_json: '{bad', updated_at: 'v' });
    expect((await call({ DB: db.DB }, '/api/ingest', 'POST', spend(10))).status).toBe(500);
    expect(db.state.row?.data_json).toBe('{bad');
  });

  it('驗證碼不留原文，帳號只留末五碼，舊紀錄也清掉', async () => {
    const db = fakeD1();
    await call({ DB: db.DB }, '/api/ingest', 'POST', { text: '您的驗證碼為 123456，帳號 0123456783151' });
    await call({ DB: db.DB }, '/api/ingest', 'POST', { text: '看不懂的通知 0123456783151' });
    expect(db.state.row?.data_json).not.toMatch(/123456/);
    const old = db.ledger();
    old.events[0].rawText = '您的驗證碼為 654321';
    expect(new MemoryLedger(old).data.events[0].rawText).toBeNull();
  });

  it('沒有變動就不回傳整本帳；過期的整本覆蓋會被擋下', async () => {
    const db = fakeD1();
    await call({ DB: db.DB }, '/api/ingest', 'POST', spend(10));
    const first = await call({ DB: db.DB }, '/api/state');
    const v = first.json.version as string;
    expect((await call({ DB: db.DB }, `/api/state?since=${encodeURIComponent(v)}`)).json).toEqual({ ok: true, unchanged: true, version: v });
    await call({ DB: db.DB }, '/api/ingest', 'POST', spend(20));
    const stale = await call({ DB: db.DB }, '/api/state', 'PUT', { data: first.json.data, replace: true, ifVersion: v });
    expect(stale.status).toBe(409);
    expect(db.ledger().transactions).toHaveLength(2);
    expect((await call({ DB: db.DB }, `/api/state?since=${encodeURIComponent(v)}`)).json.data.transactions).toHaveLength(2);
  });

  it('空白手機的一般上傳不會清空雲端', async () => {
    const db = fakeD1();
    await call({ DB: db.DB }, '/api/ingest', 'POST', spend(10));
    await call({ DB: db.DB }, '/api/state', 'PUT', { data: emptyLedger() });
    expect(db.ledger().transactions).toHaveLength(1);
  });
});
