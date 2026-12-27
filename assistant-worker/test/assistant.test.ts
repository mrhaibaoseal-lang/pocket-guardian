import { readFileSync, readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { computeSafeToSpend, DEFAULT_SETTINGS, emptyLedger } from '../../core';
import type { LedgerData, Transaction } from '../../core';
import worker, { isAuthorized } from '../src/index';
import type { Env } from '../src/index';
import { handleRpc, TOOLS } from '../src/mcp';
import { fingerprintOf, newInboxId, proposeAll, txIdFor } from '../src/inbox';
import type { InboxItem, InboxStatus, InboxStore } from '../src/inbox';
import { reconcile } from '../src/reconcile';
import { parseBankNotice } from '../src/bankNotice';
import { handleApp, isAppAuthorized } from '../src/index';
import { computeAlerts, openSnapshot, toolMonthReport, toolScold, toolSummary, toolTransactions, upcomingCharges } from '../src/tools';

const NOW = '2026-12-11T04:00:00.000Z'; // 台北 12/11 12:00
let n = 0;
function tx(p: Partial<Transaction>): Transaction {
  n += 1;
  return {
    id: `t${n}`, amount: 100, type: 'expense', method: 'cash', category: '餐飲', merchant: 'x', note: null,
    accountId: 'cash', toAccountId: null, payeeId: null, frontendSlot: null, bankSlot: null, idempotencyKey: null,
    isLocked: false, mergedMetadata: null, timeSource: 'manual', affectsBudget: false, isAdvance: false,
    deletedAt: null, occurredAt: '2026-12-05T04:00:00.000Z', createdAt: '2026-12-05T04:00:00.000Z', ...p,
  };
}
function ledger(): LedgerData {
  const l = emptyLedger();
  l.settings = { ...DEFAULT_SETTINGS, openingBank: 10000, openingCash: 1000, openingAt: '2026-01-01T00:00:00.000Z', monthlyBudget: 9000, hourlyWage: 200 };
  l.transactions = [
    tx({ amount: 300, category: '餐飲', occurredAt: '2026-12-03T04:00:00.000Z' }),
    tx({ amount: 150, category: '交通', occurredAt: '2026-12-04T04:00:00.000Z' }),
    tx({ amount: 5000, category: '購物', accountId: 'bank', method: 'debit_card', occurredAt: '2026-12-06T04:00:00.000Z' }),
    tx({ amount: 999, category: '餐飲', deletedAt: '2026-12-07T00:00:00.000Z', occurredAt: '2026-12-07T04:00:00.000Z' }),
    tx({ amount: 200, category: '餐飲', occurredAt: '2026-11-10T04:00:00.000Z' }),
    tx({ amount: 100, category: '購物', occurredAt: '2026-11-12T04:00:00.000Z' }),
    tx({ amount: 80, category: '餐飲', occurredAt: '2026-12-11T01:00:00.000Z' }),
  ];
  l.subscriptions = [
    { id: 's1', name: 'Claude', amount: 639, billingDay: 15, accountId: 'bank', isActive: true, autoPost: false, lastChargedMonth: '2026-11' },
    { id: 's2', name: 'Off', amount: 1, billingDay: 12, accountId: 'bank', isActive: false, autoPost: false, lastChargedMonth: null },
  ];
  return l;
}
const snap = () => openSnapshot(JSON.stringify(ledger()), '2026-12-11T03:59:00.000Z');

describe('唯讀查詢', () => {
  it('summary 與 App 的 computeSafeToSpend 一致', () => {
    const l = ledger();
    const s = toolSummary(snap(), NOW);
    const app = computeSafeToSpend(l.settings, l.transactions, l.subscriptions, NOW);
    expect(s.todayLeft).toBe(Math.floor(app.todayLeft));
    expect(s.dailyAllowance).toBe(app.dailyAllowance);
    expect(s.balances.bank).toBe(5000);
    expect(s.dataFreshness.cloudUpdatedAt).toBe('2026-12-11T03:59:00.000Z');
    expect(s.budgetUsedPercent).not.toBeNull();
  });
  it('固定扣款：未來 2 個月、略過停用與本月已扣', () => {
    const l = ledger();
    const up = upcomingCharges(l.subscriptions, NOW, 62);
    expect(up.map((u) => u.due)).toEqual(['2026-12-15', '2027-01-15', '2027-02-15'].slice(0, up.length));
    expect(up[0].due).toBe('2026-12-15');
    expect(up.every((u) => u.name === 'Claude')).toBe(true);
  });
  it('transactions 不含已刪除，可依分類／日期過濾', () => {
    const all = toolTransactions(snap(), { from: '2026-12-01' }, NOW);
    expect(all.transactions.some((t) => t.amount === 999)).toBe(false);
    expect(all.total).toBe(4);
    expect(toolTransactions(snap(), { category: '交通' }, NOW).total).toBe(1);
    expect(toolTransactions(snap(), { account: 'bank' }, NOW).total).toBe(1);
    expect(toolTransactions(snap(), { limit: 2 }, NOW).transactions).toHaveLength(2);
  });
  it('month_report：分類、比較與異常', () => {
    const r = toolMonthReport(snap(), '2026-12', NOW);
    expect(r.totalSpent).toBe(5530);
    expect(r.prevMonthTotal).toBe(300);
    expect(r.categories[0].category).toBe('購物');
    expect(r.anomalies.length).toBeGreaterThan(0);
    expect(toolMonthReport(snap(), undefined, NOW).month).toBe('2026-12');
  });
  it('scold：用傳入時薪，沒傳用設定', () => {
    const a = toolScold(snap(), { item: '鞋', price: 1000, hourlyWage: 250 }, NOW);
    expect(a.workHours).toBe(4);
    expect(a.hourlyWageSource).toBe('呼叫端傳入');
    const b = toolScold(snap(), { item: '鞋', price: 1000 }, NOW);
    expect(b.workHours).toBe(5);
    expect(b.hourlyWageSource).toBe('ImbrokeAF 設定');
    expect(() => toolScold(snap(), { item: 'x', price: -1 }, NOW)).toThrow();
  });
});


function fakeStore() {
  const rows: Array<InboxItem & { fp: string }> = [];
  const store: InboxStore = {
    async list(st: InboxStatus[], limit: number) { return rows.filter((r) => st.includes(r.status)).slice(0, limit); },
    async get(id: string) { return rows.find((r) => r.id === id) ?? null; },
    async insert(item: InboxItem, fp: string) { rows.push({ ...item, fp }); },
    async findRecentDuplicate(fp: string, since: string) { return rows.find((r) => r.fp === fp && r.createdAt >= since && r.status !== 'cancelled') ?? null; },
    async resolvePending(id: string, status: InboxStatus, at: string, txId: string | null) {
      const r = rows.find((x) => x.id === id);
      if (!r || r.status !== 'pending') return false;
      r.status = status; r.resolvedAt = at; r.txId = txId; return true;
    },
    async countPending() { return rows.filter((r) => r.status === 'pending').length; },
  };
  return { rows, store };
}

describe('MCP 與驗證', () => {
  const mkDeps = () => { const f = fakeStore(); return { ...f, deps: { loadSnapshot: async () => snap(), inbox: f.store } }; };
  const rpc = async (method: string, params?: unknown, deps = mkDeps().deps) => (await handleRpc({ jsonrpc: '2.0', id: 1, method, params }, deps, NOW)) as any;
  const call = async (name: string, args: unknown, deps = mkDeps().deps) => JSON.parse((await rpc('tools/call', { name, arguments: args }, deps)).result.content[0].text);

  it('initialize / tools/list / tools/call', async () => {
    expect((await rpc('initialize')).result).toMatchObject({ serverInfo: { name: 'imbroke-assistant' } });
    expect((await rpc('tools/list')).result.tools).toHaveLength(8);
    expect((await call('imbroke_summary', {})).balances.bank).toBe(5000);
    expect((await rpc('tools/call', { name: 'imbroke_delete_tx', arguments: {} })).error).toBeTruthy();
  });
  it('工具清單：沒有任何改帳、刪帳、調預算的工具', () => {
    expect(TOOLS.map((t) => t.name).sort()).toEqual([
      'imbroke_cancel', 'imbroke_inbox_status', 'imbroke_month_report', 'imbroke_propose',
      'imbroke_reconcile', 'imbroke_scold', 'imbroke_summary', 'imbroke_transactions',
    ]);
    expect(TOOLS.every((t) => t.annotations.destructiveHint === false)).toBe(true);
    expect(TOOLS.filter((t) => !t.annotations.readOnlyHint).map((t) => t.name).sort()).toEqual(['imbroke_cancel', 'imbroke_propose']);
  });
  it('propose → status → cancel；propose 完全不碰帳本', async () => {
    const m = mkDeps();
    let ledgerReads = 0;
    const deps = { ...m.deps, loadSnapshot: async () => { ledgerReads++; return snap(); } };
    const r = await call('imbroke_propose', { items: [{ kind: 'expense', amount: 80, item: '便當', category: '餐飲', occurred_at: '2026-12-11T12:30' }] }, deps);
    expect(r.results[0].result).toBe('queued');
    expect(ledgerReads).toBe(0);
    expect(m.rows[0].occurredAt).toBe('2026-12-11T04:30:00.000Z');
    expect(m.rows[0].account).toBe('cash');
    const st = await call('imbroke_inbox_status', {}, deps);
    expect(st.pending).toHaveLength(1);
    const id = r.results[0].id;
    expect((await call('imbroke_cancel', { id }, deps)).cancelled).toBe(true);
    expect((await call('imbroke_cancel', { id }, deps)).cancelled).toBe(false);
  });
  it('10 分鐘內相同內容被忽略；壞資料被擋', async () => {
    const { store, rows } = fakeStore();
    const a = await proposeAll(store, [{ kind: 'expense', amount: 80, item: '便當' }], NOW);
    const b = await proposeAll(store, [{ kind: 'expense', amount: 80, item: '便當 ' }], '2026-12-11T04:05:00.000Z');
    expect(a[0].result).toBe('queued');
    expect(b[0]).toMatchObject({ result: 'duplicate_ignored', id: a[0].id });
    const c = await proposeAll(store, [{ kind: 'expense', amount: 80, item: '便當' }], '2026-12-11T04:20:00.000Z');
    expect(c[0].result).toBe('queued');
    const bad = await proposeAll(store, [
      { kind: 'expense', amount: -5, item: 'x' }, { kind: 'expense', amount: 5, item: '  ' },
      { kind: 'transfer' as any, amount: 5, item: 'x' }, { kind: 'expense', amount: 5, item: 'x', occurredAt: '2027-05-01' },
    ], NOW);
    expect(bad.every((x) => x.result === 'rejected')).toBe(true);
    expect(rows).toHaveLength(2);
    expect(txIdFor('ai-1')).toBe('aitx-ai-1');
    expect(newInboxId()).toMatch(/^ai-/);
    expect(fingerprintOf({ kind: 'expense', account: 'cash', amount: 1, item: ' A ' })).toBe('expense|cash|1|a');
  });
  it('密語：沒設定、太短、錯的、兩把相同一律拒絕；AI 與 App 密語互不通用', () => {
    const mk = (h?: string, q = '') => [new Request(`https://x/mcp${q}`, { method: 'POST', headers: h ? { Authorization: h } : {} }), new URL(`https://x/mcp${q}`)] as const;
    const good = 'a'.repeat(32);
    const app = 'b'.repeat(32);
    expect(isAuthorized(...mk(`Bearer ${good}`), {} as Env)).toBe(false);
    expect(isAuthorized(...mk('Bearer short'), { AI_TOKEN: 'short' } as Env)).toBe(false);
    expect(isAuthorized(...mk('Bearer wrong'), { AI_TOKEN: good } as Env)).toBe(false);
    expect(isAuthorized(...mk(), { AI_TOKEN: good } as Env)).toBe(false);
    expect(isAuthorized(...mk(`Bearer ${good}`), { AI_TOKEN: good, APP_TOKEN: app } as Env)).toBe(true);
    expect(isAuthorized(...mk(undefined, `?token=${good}`), { AI_TOKEN: good } as Env)).toBe(true);
    expect(isAuthorized(...mk(`Bearer ${app}`), { AI_TOKEN: good, APP_TOKEN: app } as Env)).toBe(false);
    expect(isAppAuthorized(...mk(`Bearer ${good}`), { AI_TOKEN: good, APP_TOKEN: app } as Env)).toBe(false);
    expect(isAppAuthorized(...mk(`Bearer ${app}`), { AI_TOKEN: good, APP_TOKEN: app } as Env)).toBe(true);
    expect(isAuthorized(...mk(`Bearer ${good}`), { AI_TOKEN: good, APP_TOKEN: good } as Env)).toBe(false);
  });
  it('fetch：無密語 401；AI 走 /mcp、App 走 /app，且帳本只做 SELECT', async () => {
    const ai = 'k'.repeat(32);
    const app = 'p'.repeat(32);
    const queries: string[] = [];
    const db = {
      prepare: (q: string) => {
        queries.push(q);
        const res = { first: async () => ({ data_json: JSON.stringify(ledger()), updated_at: 'u', n: 0 }), all: async () => ({ results: [] }), run: async () => ({ meta: { changes: 1 } }) };
        return { bind: () => res };
      },
    };
    const env = { AI_TOKEN: ai, APP_TOKEN: app, DB: db } as unknown as Env;
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'imbroke_summary', arguments: {} } });
    expect((await worker.fetch(new Request('https://x/mcp', { method: 'POST', body }), env)).status).toBe(401);
    expect((await worker.fetch(new Request('https://x/app/inbox', { headers: { Authorization: `Bearer ${ai}` } }), env)).status).toBe(401);
    expect((await worker.fetch(new Request('https://x/mcp', { method: 'POST', body, headers: { Authorization: `Bearer ${app}` } }), env)).status).toBe(401);
    expect(queries).toHaveLength(0);
    expect((await worker.fetch(new Request('https://x/mcp', { method: 'POST', body, headers: { Authorization: `Bearer ${ai}` } }), env)).status).toBe(200);
    expect(queries.every((q) => /^\s*SELECT/i.test(q))).toBe(true);
    const inbox = await worker.fetch(new Request('https://x/app/inbox', { headers: { Authorization: `Bearer ${app}` } }), env);
    expect(inbox.status).toBe(200);
    const note = await worker.fetch(new Request('https://x/mcp', { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }), headers: { Authorization: `Bearer ${ai}` } }), env);
    expect(note.status).toBe(202);
  });
  it('App 端點：確認一次後重送是冪等的；已取消的不能再確認', async () => {
    const { store } = fakeStore();
    const [r] = await proposeAll(store, [{ kind: 'income', account: 'bank', amount: 500, item: '轉入' }], NOW);
    const post = (b: unknown) => handleApp(new Request('https://x/app/resolve', { method: 'POST', body: JSON.stringify(b) }), new URL('https://x/app/resolve'), store, NOW);
    expect(((await (await post({ id: r.id, status: 'confirmed', txId: txIdFor(r.id!) })).json()) as any).ok).toBe(true);
    expect(((await (await post({ id: r.id, status: 'confirmed' })).json()) as any).already).toBe(true);
    expect((await post({ id: r.id, status: 'rejected' })).status).toBe(409);
    expect((await post({ id: 'nope', status: 'confirmed' })).status).toBe(404);
    expect((await post({ id: r.id, status: 'cancelled' })).status).toBe(400);
  });
  it('原始碼：寫入 SQL 只碰 ai_inbox／imbroke_push_log；沒有 INGEST_TOKEN／loadLedger／saveLedger', () => {
    for (const f of readdirSync(new URL('../src', import.meta.url))) {
      const src = readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
      for (const m of src.matchAll(/`([^`]*)`|'([^'\n]*)'/g)) {
        const sql = m[1] ?? m[2] ?? '';
        if (/\b(INSERT|UPDATE|DELETE|DROP|CREATE|ALTER|REPLACE)\b\s+(INTO|TABLE|IF|FROM|\w+\s+SET)/i.test(sql)) expect(sql).toMatch(/ai_inbox|imbroke_push_log/);
      }
      expect(src).not.toMatch(/INGEST_TOKEN|loadLedger|saveLedger/);
      expect(src).not.toMatch(/ledger_snapshot[^`']*\b(INSERT|UPDATE|DELETE)\b/i);
    }
  });
});

describe('對帳', () => {
  const bankTx = (p: Partial<Transaction>) => tx({ accountId: 'bank', method: 'bank_transfer', ...p });
  it('完全一致、日期差一天、刷卡晚入帳、手續費拆分、各自對上；剩下的才是漏記', () => {
    const txs = [
      bankTx({ amount: 100, occurredAt: '2026-12-01T04:00:00.000Z' }), // 精確
      bankTx({ amount: 200, occurredAt: '2026-12-02T04:00:00.000Z' }), // 銀行晚一天
      bankTx({ amount: 300, method: 'debit_card', occurredAt: '2026-12-03T04:00:00.000Z' }), // 刷卡 3 天後入帳
      bankTx({ amount: 1000, occurredAt: '2026-12-05T04:00:00.000Z', merchant: '轉給朋友' }),
      bankTx({ amount: 10, occurredAt: '2026-12-05T04:00:00.000Z', merchant: '轉帳手續費', category: '手續費' }),
      bankTx({ amount: 77, occurredAt: '2026-12-04T04:00:00.000Z', merchant: '帳本多的' }),
      bankTx({ amount: 55, occurredAt: '2026-12-10T04:00:00.000Z', merchant: '剛記的' }),
      bankTx({ amount: 999, occurredAt: '2026-12-04T04:00:00.000Z', deletedAt: '2026-12-05T00:00:00.000Z' }), // 已刪除不算
    ];
    const r = reconcile([
      { date: '2026-12-01', direction: '轉出', amount: 100 },
      { date: '2026-12-03', direction: '轉出', amount: 200 },
      { date: '2026-12-06', direction: '轉出', amount: 300 },
      { date: '2026-12-05', direction: '轉出', amount: 1010, summary: '轉帳' },
      { date: '2026-12-07', direction: '轉入', amount: 450, summary: '他人轉入' },
      { date: '2026-12-08', direction: '轉出', amount: 20, summary: '漏的' },
    ], txs, { to: '2026-12-10' });
    expect(r.matched).toBe(4);
    expect(r.bankOnly.map((b) => b.amount).sort((a, b) => a - b)).toEqual([20, 450]);
    expect(r.bankOnly.find((b) => b.amount === 450)!.suggestion).toMatchObject({ kind: 'income', account: 'bank', item: '他人轉入' });
    expect(r.ledgerOnly.map((l) => l.amount).sort((a, b) => a - b)).toEqual([55, 77]);
    expect(r.ledgerOnly.find((l) => l.amount === 55)!.maybePending).toBe(true);
    expect(r.ledgerOnly.find((l) => l.amount === 77)!.maybePending).toBe(false);
  });
  it('海外刷卡、退刷、捷運：對上原本的刷卡並列出差額，不當成漏記', () => {
    const at = (d: string) => `${d}T04:00:00.000Z`;
    const cardTx = (amount: number, d: string, merchant: string | null = null) =>
      bankTx({ amount, method: 'debit_card', occurredAt: at(d), merchant });
    const txs = [
      cardTx(240, '2026-12-15'), cardTx(95, '2026-12-15'), cardTx(348, '2026-12-18'), cardTx(263, '2026-12-19'),
      cardTx(1, '2026-12-06', 'MT Taipei Rapid Transi'), cardTx(35, '2026-12-06'),
    ];
    const out = (date: string, amount: number, summary: string) => ({ date, direction: '轉出' as const, amount, summary });
    const r = reconcile([
      out('2026-12-14', 35, '全家便利'), out('2026-12-15', 60, '臺北大眾'),
      out('2026-12-16', 1, 'DB 卡'), out('2026-12-16', 90, 'DB 卡'),
      { date: '2026-12-16', direction: '轉入', amount: 1, summary: 'DB 卡' }, { date: '2026-12-16', direction: '轉入', amount: 90, summary: 'DB 卡' },
      out('2026-12-17', 3, 'DB 卡'), out('2026-12-17', 229, 'DB 卡'), out('2026-12-17', 100, '連線銀行'),
      out('2026-12-21', 4, 'DB 卡'), out('2026-12-21', 332, 'DB 卡'),
      out('2026-12-22', 3, 'DB 卡'), out('2026-12-22', 250, 'DB 卡'),
    ], txs);
    expect(r.bankOnly.map((b) => b.amount)).toEqual([100]);
    expect(r.ledgerOnly).toEqual([]);
    expect(r.amountDiffs.map((d) => [d.ledgerAmount, d.bankAmount]).sort((a, b) => a[0] - b[0])).toEqual([[1, 60], [95, 0], [240, 232], [263, 253], [348, 336]]);
  });
  it('轉帳不會配到同金額的刷卡；App 對帳補過的轉入不算漏記', () => {
    const at = (d: string) => `${d}T04:00:00.000Z`;
    const txs = [
      bankTx({ amount: 200, method: 'debit_card', occurredAt: at('2026-12-24') }),
      bankTx({ amount: 205, method: 'debit_card', occurredAt: at('2026-12-21') }),
      bankTx({ type: 'adjustment', amount: 200, method: 'other', occurredAt: at('2026-12-26') }),
    ];
    const r = reconcile([
      { date: '2026-12-24', direction: '轉出', amount: 205, summary: '連加*麥' },
      { date: '2026-12-25', direction: '轉入', amount: 200, summary: '阮 * 豫' },
      { date: '2026-12-26', direction: '轉出', amount: 200, summary: '阮 * 豫' },
      { date: '2026-12-26', direction: '轉出', amount: 200, summary: '中信銀行' },
    ], txs);
    expect(r.matched).toBe(2);
    expect(r.bankOnly.map((b) => [b.direction, b.summary])).toEqual([['轉出', '阮 * 豫'], ['轉出', '中信銀行']]);
    expect(r.ledgerOnly.map((l) => l.amount)).toEqual([200]);
  });
  it('同金額兩筆各對一筆；現金帳不參與；壞資料丟錯', () => {
    const txs = [bankTx({ amount: 20 }), bankTx({ amount: 20 }), tx({ amount: 20, accountId: 'cash' })];
    const rows = [{ date: '2026-12-05', direction: '轉出' as const, amount: 20 }, { date: '2026-12-05', direction: '轉出' as const, amount: 20 }, { date: '2026-12-05', direction: '轉出' as const, amount: 20 }];
    const r = reconcile(rows, txs);
    expect(r.matched).toBe(2);
    expect(r.bankOnly).toHaveLength(1);
    expect(() => reconcile([], txs)).toThrow();
    expect(() => reconcile([{ date: '12/5', direction: '轉出', amount: 1 }], txs)).toThrow();
  });
  it('提醒：扣款前 2 天與當天、預算 90%、今天超支', () => {
    const ch = [{ name: 'A', amount: 1, due: 'd', daysAway: 2 }, { name: 'B', amount: 2, due: 'd', daysAway: 0 }, { name: 'C', amount: 3, due: 'd', daysAway: 1 }];
    expect(computeAlerts(ch, 91, -5).map((a) => a.type)).toEqual(['subscription_soon', 'subscription_today', 'budget_90', 'over_today']);
    expect(computeAlerts([], 89.9, 0)).toEqual([]);
    expect(computeAlerts([], null, 10)).toEqual([]);
  });
});

describe('玉山每日帳務通知解析（假資料）', () => {
  const table = `玉山網路銀行每日帳務訊息通知
謹通知 您有 4 筆帳務通知，明細如下：
類別 | 通知訊息 | 帳號 | 日期 | 幣別/金額 | 備註
帳務異動 | 帳務異動-轉出 | ****1234 | 2026/12/05 | 交易金額：NTD 1,010 | 轉帳給小明
帳務異動 | 帳務異動-轉入 | ****1234 | 2026/12/05 | 交易金額：NTD 2,000 | 
帳務異動 | 帳務異動-轉出 | ****1234 | 2026/12/6 | 交易金額：NTD 85 | 全家便利商店
帳務異動 | 帳務異動-轉出 | ****1234 | 2026/12/06 | 交易金額：NTD 3,000.50 | ATM提款`;
  it('管線分隔的表格：方向、日期、金額、備註都對', async () => {
    const r = parseBankNotice(table);
    expect(r.expected).toBe(4);
    expect(r.warnings).toEqual([]);
    expect(r.rows).toEqual([
      { date: '2026-12-05', direction: '轉出', amount: 1010, summary: '轉帳給小明' },
      { date: '2026-12-05', direction: '轉入', amount: 2000 },
      { date: '2026-12-06', direction: '轉出', amount: 85, summary: '全家便利商店' },
      { date: '2026-12-06', direction: '轉出', amount: 3000.5, summary: 'ATM提款' },
    ]);
  });
  it('每格一行（郵件轉純文字常見）、HTML 也能解析；筆數不符會警告', () => {
    const lines = `您有 2 筆帳務通知\n帳務異動\n帳務異動-轉出\n****1234\n2026/12/01\n交易金額：NTD 100\n早餐\n帳務異動\n帳務異動-轉入\n****1234\n2026/12/02\n交易金額：NTD 50\n`;
    const r = parseBankNotice(lines);
    expect(r.rows).toEqual([
      { date: '2026-12-01', direction: '轉出', amount: 100, summary: '早餐' },
      { date: '2026-12-02', direction: '轉入', amount: 50 },
    ]);
    const html = '<table><tr><td>帳務異動</td><td>帳務異動-轉出</td><td>****1234</td><td>2026/12/03</td><td>交易金額：NTD 20</td><td>x</td></tr></table>';
    expect(parseBankNotice(html).rows).toEqual([{ date: '2026-12-03', direction: '轉出', amount: 20, summary: 'x' }]);
    expect(parseBankNotice(table.replace('您有 4 筆', '您有 5 筆')).warnings[0]).toMatch(/5 筆.*4 筆/);
    expect(parseBankNotice('hello').warnings[0]).toMatch(/沒有找到/);
    expect(parseBankNotice('帳務異動-轉出 | ****1 | 交易金額：NTD 5').warnings[0]).toMatch(/缺少日期/);
  });
  it('imbroke_reconcile 直接吃信件內文：對得上的消掉，剩下的列出', async () => {
    const f = fakeStore();
    const l = ledger();
    l.transactions = [
      tx({ amount: 1000, accountId: 'bank', method: 'bank_transfer', occurredAt: '2026-12-05T04:00:00.000Z' }),
      tx({ amount: 10, accountId: 'bank', method: 'other', category: '手續費', merchant: '轉帳手續費', occurredAt: '2026-12-05T04:00:00.000Z' }),
      tx({ amount: 85, accountId: 'bank', method: 'debit_card', occurredAt: '2026-12-06T04:00:00.000Z' }),
    ];
    const deps = { loadSnapshot: async () => openSnapshot(JSON.stringify(l), 'u'), inbox: f.store };
    const r: any = JSON.parse(((await handleRpc({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'imbroke_reconcile', arguments: { notice_text: table } } }, deps, NOW)) as any).result.content[0].text);
    expect(r.noticeParse).toMatchObject({ parsedRows: 4, expectedByEmail: 4 });
    expect(r.matched).toBe(2);
    expect(r.bankOnly.map((b: any) => b.amount).sort((a: number, b: number) => a - b)).toEqual([2000, 3001]);
    const none: any = await handleRpc({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'imbroke_reconcile', arguments: {} } }, deps, NOW);
    expect(none.result.isError).toBe(true);
  });
});
