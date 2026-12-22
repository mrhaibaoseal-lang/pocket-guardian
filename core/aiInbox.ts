// App 端處理「AI 送來待確認的帳」：把收件匣項目變成本機交易（和手動記帳一樣），純函式、可測試。
import { createIncome, createManualExpense } from './dedupe';
import type { AccountId, Transaction } from './types';

export interface AiInboxItem {
  id: string;
  createdAt: string;
  status: 'pending' | 'confirmed' | 'rejected' | 'cancelled';
  kind: 'expense' | 'income';
  account: 'cash' | 'bank';
  amount: number;
  item: string;
  category: string | null;
  occurredAt: string;
  source: 'verbal' | 'reconcile';
  note: string | null;
}

/** 使用者在確認卡上改過的內容。 */
export interface AiConfirmEdits {
  amount: number;
  item: string;
  category: string | null;
  account: AccountId;
  occurredAt: string;
}

/** 交易 id 由收件匣 id 推出來：同一筆重複確認也不會重複記帳。 */
export function aiTxId(inboxId: string): string {
  return `aitx-${inboxId}`;
}

export function aiSourceLabel(source: AiInboxItem['source']): string {
  return source === 'reconcile' ? 'AI 補記（對帳）' : 'AI 補記（口頭）';
}

export function buildAiTransaction(item: AiInboxItem, edits: AiConfirmEdits, now: string): Transaction {
  const id = aiTxId(item.id);
  const label = edits.item.trim() || item.item;
  const note = [aiSourceLabel(item.source), item.note].filter(Boolean).join('｜');
  if (item.kind === 'income') {
    const tx = createIncome(id, edits.amount, edits.account, note, edits.occurredAt);
    tx.merchant = label;
    tx.category = edits.category?.trim() || '收入';
    tx.createdAt = now;
    return tx;
  }
  const tx = createManualExpense({
    id,
    amount: edits.amount,
    method: edits.account === 'cash' ? 'cash' : 'bank_transfer',
    category: edits.category?.trim() || '其他',
    merchant: label,
    note,
    occurredAt: edits.occurredAt,
    now,
  });
  // 補記的帳不再等通知配對：記成已鎖定的手動帳，和手動補記的做法一樣，避免之後被通知重複合併或吃掉。
  tx.frontendSlot = null;
  tx.isLocked = true;
  return tx;
}

/** 使用者 2026-12-22 同意自動入帳；在這之前送來的仍要手動確認。 */
export const AUTO_BOOK_SINCE = '2026-12-22T10:30:00.000Z';

/**
 * 對帳補的帳能不能直接入帳：只限銀行帳戶、來源是對帳。前後一天已有同金額的帳（含已刪除、含 AI 補的）
 * 就不自動記，留給使用者確認，避免重複或把使用者刪掉的帳加回來。
 */
export function canAutoBook(item: AiInboxItem, txs: Transaction[]): boolean {
  if (item.source !== 'reconcile' || item.account !== 'bank' || item.status !== 'pending') return false;
  if (!(item.amount > 0) || !(Date.parse(item.createdAt) >= Date.parse(AUTO_BOOK_SINCE))) return false;
  const t0 = Date.parse(item.occurredAt);
  if (!Number.isFinite(t0)) return false;
  return !txs.some(
    (t) =>
      t.accountId === 'bank' &&
      Math.abs(t.amount) === item.amount &&
      Math.abs(Date.parse(t.occurredAt) - t0) <= 24 * 3600_000,
  );
}

export function buildAutoTransaction(item: AiInboxItem, now: string): Transaction {
  const tx = buildAiTransaction(item, { ...item }, now);
  tx.note = ['對帳自動補', item.note].filter(Boolean).join('｜');
  return tx;
}

/** 確認卡上的提醒：本機帳本在那個時間前後一天有沒有同帳戶、同金額的帳。 */
export function findSimilarTx(
  txs: Transaction[],
  q: { amount: number; account: AccountId; occurredAt: string },
): Transaction | null {
  const t0 = Date.parse(q.occurredAt);
  return (
    txs.find(
      (t) =>
        !t.deletedAt &&
        t.accountId === q.account &&
        Math.abs(t.amount) === q.amount &&
        Math.abs(Date.parse(t.occurredAt) - t0) <= 24 * 3600_000 &&
        !t.id.startsWith('aitx-'),
    ) ?? null
  );
}
