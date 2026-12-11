import { readFileSync, readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { computeSafeToSpend, DEFAULT_SETTINGS, emptyLedger } from '../../core';
import type { LedgerData, Transaction } from '../../core';
import worker, { isAuthorized } from '../src/index';
import type { Env } from '../src/index';
import { handleRpc, TOOLS } from '../src/mcp';
import { openSnapshot, toolMonthReport, toolScold, toolSummary, toolTransactions, upcomingCharges } from '../src/tools';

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

describe('MCP 與驗證', () => {
  const rpc = async (method: string, params?: unknown) => (await handleRpc({ jsonrpc: '2.0', id: 1, method, params }, async () => snap(), NOW)) as any;
  it('initialize / tools/list / tools/call', async () => {
    expect((await rpc('initialize')).result).toMatchObject({ serverInfo: { name: 'imbroke-assistant' } });
    expect((await rpc('tools/list')).result.tools).toHaveLength(4);
    const r: any = await rpc('tools/call', { name: 'imbroke_summary', arguments: {} });
    expect(JSON.parse(r.result.content[0].text).balances.bank).toBe(5000);
    const bad: any = await rpc('tools/call', { name: 'imbroke_propose', arguments: {} });
    expect(bad.error).toBeTruthy();
  });
  it('每個工具都標示唯讀、而且沒有寫入類工具', () => {
    expect(TOOLS.every((t) => t.annotations.readOnlyHint)).toBe(true);
    expect(TOOLS.map((t) => t.name).sort()).toEqual(['imbroke_month_report', 'imbroke_scold', 'imbroke_summary', 'imbroke_transactions']);
  });
  it('密語：沒設定、太短、錯的一律拒絕', () => {
    const mk = (h?: string, q = '') => [new Request(`https://x/mcp${q}`, { method: 'POST', headers: h ? { Authorization: h } : {} }), new URL(`https://x/mcp${q}`)] as const;
    const good = 'a'.repeat(32);
    expect(isAuthorized(...mk(`Bearer ${good}`), {} as Env)).toBe(false);
    expect(isAuthorized(...mk('Bearer short'), { AI_TOKEN: 'short' } as Env)).toBe(false);
    expect(isAuthorized(...mk('Bearer wrong'), { AI_TOKEN: good } as Env)).toBe(false);
    expect(isAuthorized(...mk(), { AI_TOKEN: good } as Env)).toBe(false);
    expect(isAuthorized(...mk(`Bearer ${good}`), { AI_TOKEN: good } as Env)).toBe(true);
    expect(isAuthorized(...mk(undefined, `?token=${good}`), { AI_TOKEN: good } as Env)).toBe(true);
  });
  it('fetch：無密語 401；有密語走完整流程且只做 SELECT', async () => {
    const good = 'k'.repeat(32);
    const queries: string[] = [];
    const env = {
      AI_TOKEN: good,
      DB: { prepare: (q: string) => { queries.push(q); return { bind: () => ({ first: async () => ({ data_json: JSON.stringify(ledger()), updated_at: 'u' }) }) }; } },
    } as unknown as Env;
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'imbroke_summary', arguments: {} } });
    const r401 = await worker.fetch(new Request('https://x/mcp', { method: 'POST', body }), env);
    expect(r401.status).toBe(401);
    expect(queries).toHaveLength(0);
    const r = await worker.fetch(new Request('https://x/mcp', { method: 'POST', body, headers: { Authorization: `Bearer ${good}` } }), env);
    expect(r.status).toBe(200);
    expect(queries.every((q) => /^\s*SELECT/i.test(q))).toBe(true);
    const note = await worker.fetch(new Request('https://x/mcp', { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }), headers: { Authorization: `Bearer ${good}` } }), env);
    expect(note.status).toBe(202);
  });
  it('原始碼沒有任何寫入 SQL、沒有引用 INGEST_TOKEN／loadLedger', () => {
    for (const f of readdirSync(new URL('../src', import.meta.url))) {
      const src = readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
      expect(src).not.toMatch(/\b(INSERT|UPDATE|DELETE|DROP|CREATE|ALTER|REPLACE)\b\s+(INTO|TABLE|FROM|\w+\s+SET)/i);
      expect(src).not.toMatch(/INGEST_TOKEN|loadLedger|saveLedger|\.run\(/);
    }
  });
});
