/**
 * 對帳：把銀行明細（Muse 從信件解析出來）和帳本的銀行帳戶逐筆比對。純函式、唯讀。
 * 規則來自 reconcile/reconcile.py，再加上 2026-11 / 12 對帳學到的兩件事：
 *  - 銀行日期是「入帳日」，刷卡通常比消費日晚 2～4 天；
 *  - 他行轉帳的銀行金額 ＝ 本金 ＋ 手續費（10 或 15），帳本把手續費記成另一筆。
 */
import { addDays, taipeiDate } from '../../core';
import type { Transaction } from '../../core';

export interface BankRow {
  /** YYYY-MM-DD（銀行入帳日） */
  date: string;
  direction: '轉出' | '轉入';
  amount: number;
  summary?: string;
}

interface LedgerRow {
  id: string;
  date: string;
  dir: '轉出' | '轉入';
  amount: number;
  label: string;
  card: boolean;
  isFee: boolean;
}

const FEES = [10, 15];

function ledgerRows(txs: Transaction[]): LedgerRow[] {
  const out: LedgerRow[] = [];
  for (const t of txs) {
    if (t.deletedAt) continue;
    let dir: '轉出' | '轉入' | null = null;
    if (t.type === 'expense' && t.accountId === 'bank') dir = '轉出';
    else if (t.type === 'income' && t.accountId === 'bank') dir = '轉入';
    else if (t.type === 'transfer' && t.accountId === 'bank') dir = '轉出';
    else if (t.type === 'transfer' && t.toAccountId === 'bank') dir = '轉入';
    if (!dir) continue; // 校正餘額不參與比對
    const label = t.merchant ?? t.category ?? '';
    out.push({
      id: t.id,
      date: taipeiDate(t.occurredAt),
      dir,
      amount: Math.round(Math.abs(t.amount)),
      label,
      card: t.method === 'debit_card' || t.method === 'apple_pay',
      isFee: t.type === 'expense' && /手續費/.test(`${label} ${t.category ?? ''}`),
    });
  }
  return out;
}

export interface ReconcileResult {
  range: { from: string; to: string };
  bankRows: number;
  matched: number;
  /** 銀行有、帳本沒有：可能是漏記，由使用者決定要不要補。 */
  bankOnly: Array<BankRow & { suggestion: { kind: 'expense' | 'income'; account: 'bank'; amount: number; item: string; occurredAt: string } }>;
  /** 帳本有、銀行沒有。maybePending＝日期離明細結尾太近，可能還沒入帳。 */
  ledgerOnly: Array<{ id: string; date: string; direction: string; amount: number; label: string; maybePending: boolean }>;
  notes: string[];
}

export function reconcile(bank: BankRow[], txs: Transaction[], range?: { from?: string; to?: string }): ReconcileResult {
  if (!Array.isArray(bank) || bank.length === 0) throw new Error('bank_rows 不能是空的');
  const rows = bank.map((b) => {
    const amount = Math.round(Math.abs(Number(b.amount)));
    if (!/^\d{4}-\d{2}-\d{2}$/.test(b.date)) throw new Error(`日期格式不正確：${b.date}`);
    if (b.direction !== '轉出' && b.direction !== '轉入') throw new Error(`direction 必須是 轉出 或 轉入：${b.direction}`);
    if (!(amount > 0)) throw new Error(`金額不正確：${b.amount}`);
    return { ...b, amount };
  });
  const from = range?.from ?? rows.map((r) => r.date).sort()[0];
  const to = range?.to ?? rows.map((r) => r.date).sort().slice(-1)[0];

  // 帳本範圍多留前後幾天，容納刷卡入帳延遲與日期差一天。
  const lo = addDays(from, -5);
  const hi = addDays(to, 1);
  const ledger = ledgerRows(txs).filter((l) => l.date >= lo && l.date <= hi);
  const used = new Set<string>();
  const take = (pred: (l: LedgerRow) => boolean): LedgerRow | null => {
    const hit = ledger.find((l) => !used.has(l.id) && pred(l));
    if (hit) used.add(hit.id);
    return hit ?? null;
  };

  const unmatched: typeof rows = [];
  const pass = (list: typeof rows, fn: (b: (typeof rows)[number]) => boolean) => list.filter((b) => !fn(b));
  let matched = 0;
  let pending = rows;

  // 1. 日期、方向、金額完全一致
  pending = pass(pending, (b) => !!take((l) => l.date === b.date && l.dir === b.direction && l.amount === b.amount) && ++matched > 0);
  // 2. 日期差一天
  pending = pass(pending, (b) => !!take((l) => l.dir === b.direction && l.amount === b.amount && Math.abs(Date.parse(l.date) - Date.parse(b.date)) <= 86_400_000) && ++matched > 0);
  // 3. 刷卡：消費日在入帳日前 2～4 天
  pending = pass(
    pending,
    (b) =>
      b.direction === '轉出' &&
      !!take((l) => l.card && l.dir === '轉出' && l.amount === b.amount && l.date < b.date && l.date >= addDays(b.date, -4)) &&
      ++matched > 0,
  );
  // 4. 他行轉帳：銀行金額 ＝ 本金 ＋ 手續費，手續費在帳本是另一筆（也一起消耗掉）
  pending = pass(pending, (b) => {
    if (b.direction !== '轉出') return false;
    for (const fee of FEES) {
      const principal = b.amount - fee;
      if (principal <= 0) continue;
      const near = (l: LedgerRow) => Math.abs(Date.parse(l.date) - Date.parse(b.date)) <= 86_400_000;
      const p = take((l) => l.dir === '轉出' && !l.isFee && l.amount === principal && near(l));
      if (!p) continue;
      take((l) => l.isFee && l.amount === fee && near(l)); // 沒有手續費那筆也算對上，只是帳本少記手續費
      matched += 1;
      return true;
    }
    return false;
  });
  unmatched.push(...pending);

  const notes: string[] = [];
  const bankOnly = unmatched.map((b) => ({
    ...b,
    suggestion: {
      kind: (b.direction === '轉入' ? 'income' : 'expense') as 'income' | 'expense',
      account: 'bank' as const,
      amount: b.amount,
      item: b.summary?.trim() || (b.direction === '轉入' ? '銀行轉入' : '銀行轉出'),
      occurredAt: `${b.date}T12:00`,
    },
  }));
  if (bankOnly.length) notes.push('銀行日期是入帳日，實際消費可能更早；補記前請跟使用者確認時間與品項。');

  const cutoff = addDays(to, -4);
  const ledgerOnly = ledger
    .filter((l) => !used.has(l.id) && l.date >= from && l.date <= to)
    .map((l) => ({ id: l.id, date: l.date, direction: l.dir, amount: l.amount, label: l.label, maybePending: l.date > cutoff }));
  if (ledgerOnly.some((l) => l.maybePending)) notes.push('標記 maybePending 的帳本紀錄離明細結尾不到 4 天，可能只是銀行還沒入帳。');

  return { range: { from, to }, bankRows: rows.length, matched, bankOnly, ledgerOnly, notes };
}
