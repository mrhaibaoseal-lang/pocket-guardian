import { describe, expect, it } from 'vitest';
import { aiTxId, buildAiTransaction, computeBalances, DEFAULT_SETTINGS, emptyLedger, findSimilarTx, MemoryLedger } from '../index';
import type { AiInboxItem } from '../index';

const NOW = '2026-12-11T04:00:00.000Z';
const item = (p: Partial<AiInboxItem> = {}): AiInboxItem => ({
  id: 'ai-1', createdAt: NOW, status: 'pending', kind: 'expense', account: 'cash', amount: 80, item: '便當',
  category: '餐飲', occurredAt: '2026-12-11T03:30:00.000Z', source: 'verbal', note: null, ...p,
});
const edits = (i: AiInboxItem) => ({ amount: i.amount, item: i.item, category: i.category, account: i.account, occurredAt: i.occurredAt });

describe('AI 待確認 → 本機交易', () => {
  it('現金支出：和手動記帳一樣、標示 AI 補記（口頭）、id 由收件匣推出', () => {
    const i = item();
    const tx = buildAiTransaction(i, edits(i), NOW);
    expect(tx).toMatchObject({ id: 'aitx-ai-1', type: 'expense', accountId: 'cash', amount: 80, merchant: '便當', category: '餐飲', isLocked: true });
    expect(tx.note).toBe('AI 補記（口頭）');
    expect(aiTxId('ai-1')).toBe(tx.id);
  });
  it('銀行支出（對帳）：已鎖定、不等通知配對', () => {
    const i = item({ account: 'bank', source: 'reconcile', note: '12/5 轉出', item: '轉帳' });
    const tx = buildAiTransaction(i, edits(i), NOW);
    expect(tx).toMatchObject({ accountId: 'bank', method: 'bank_transfer', frontendSlot: null, isLocked: true });
    expect(tx.note).toBe('AI 補記（對帳）｜12/5 轉出');
  });
  it('收入、使用者改過內容；餘額正確且重複 upsert 不會記兩筆', () => {
    const i = item({ kind: 'income', account: 'bank', amount: 500, item: '轉入' });
    const l = emptyLedger();
    l.settings = { ...DEFAULT_SETTINGS, openingAt: '2026-01-01T00:00:00.000Z', openingBank: 1000 };
    const ledger = new MemoryLedger(l);
    const tx = buildAiTransaction(i, { ...edits(i), amount: 450, item: '朋友還錢', account: 'cash' }, NOW);
    ledger.upsert(tx);
    ledger.upsert(buildAiTransaction(i, { ...edits(i), amount: 450, item: '朋友還錢', account: 'cash' }, NOW));
    expect(ledger.data.transactions.filter((t) => t.id === 'aitx-ai-1')).toHaveLength(1);
    expect(tx).toMatchObject({ type: 'income', accountId: 'cash', amount: 450, merchant: '朋友還錢' });
    expect(computeBalances(ledger.data.settings, ledger.data.transactions)).toEqual({ bank: 1000, cash: 450 });
  });
  it('相似帳提醒：同帳戶同金額前後一天；已刪除與 AI 自己記的不算', () => {
    const l = new MemoryLedger(emptyLedger());
    const i = item();
    const mine = buildAiTransaction(i, edits(i), NOW);
    l.upsert(mine);
    const q = { amount: 80, account: 'cash' as const, occurredAt: i.occurredAt };
    expect(findSimilarTx(l.data.transactions, q)).toBeNull();
    const other = buildAiTransaction(item({ id: 'ai-2' }), edits(i), NOW);
    other.id = 'manual-1';
    other.occurredAt = '2026-12-10T10:00:00.000Z';
    expect(findSimilarTx([other], q)?.id).toBe('manual-1');
    expect(findSimilarTx([{ ...other, deletedAt: NOW }], q)).toBeNull();
    expect(findSimilarTx([{ ...other, occurredAt: '2026-12-08T00:00:00.000Z' }], q)).toBeNull();
  });
});
