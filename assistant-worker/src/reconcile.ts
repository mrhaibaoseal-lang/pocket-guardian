/**
 * 對帳：把銀行明細（Muse 從信件解析出來）和帳本的銀行帳戶逐筆比對。純函式、唯讀。
 * 規則來自 reconcile/reconcile.py，再加上 2026-11 / 12 對帳學到的兩件事：
 *  - 銀行日期是「入帳日」，刷卡通常比消費日晚 2～4 天；
 *  - 他行轉帳的銀行金額 ＝ 本金 ＋ 手續費（10 或 15），帳本把手續費記成另一筆。
 *  - 刷卡當下是授權金額，實扣可能不同：海外刷卡（備註「DB 卡」）會改匯率再加手續費，捷運先授權 1 元。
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
/** 海外刷卡的入帳備註，手續費也是同一個備註。 */
const FOREIGN_CARD = /DB\s*卡/;
const TRANSIT = /大眾捷運|臺北大眾|台北大眾|捷運|Rapid Trans/i;
/** 備註是遮罩的人名（阮 * 豫）或銀行名（中信銀行、國世銀）＝轉帳，不是刷卡。「連加*麥」是 LINE Pay 刷卡，不算。 */
const TRANSFER = /^[\u4e00-\u9fff]\s*[*＊]+\s*[\u4e00-\u9fff]?$|銀(行)?$/;
const isTransfer = (b: { summary?: string }) => TRANSFER.test((b.summary ?? '').trim());
/** 遇到週末，刷卡最晚約 10 天後才入帳。 */
const CARD_MAX_DAYS = 10;

function ledgerRows(txs: Transaction[]): LedgerRow[] {
  const out: LedgerRow[] = [];
  for (const t of txs) {
    if (t.deletedAt) continue;
    let dir: '轉出' | '轉入' | null = null;
    if (t.type === 'expense' && t.accountId === 'bank') dir = '轉出';
    else if (t.type === 'income' && t.accountId === 'bank') dir = '轉入';
    else if (t.type === 'transfer' && t.accountId === 'bank') dir = '轉出';
    else if (t.type === 'transfer' && t.toAccountId === 'bank') dir = '轉入';
    if (!dir) continue; // 校正餘額另外比對（步驟 8）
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
  /** 帳本記的是刷卡授權金額，和銀行實扣不同。diff＝實扣－帳本（正數要補支出，負數要補收入）。 */
  amountDiffs: Array<{ id: string; date: string; label: string; ledgerAmount: number; bankAmount: number; diff: number; reason: string }>;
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
  const lo = addDays(from, -CARD_MAX_DAYS);
  const hi = addDays(to, 1);
  const ledger = ledgerRows(txs).filter((l) => l.date >= lo && l.date <= hi);
  const used = new Set<string>();
  const take = (pred: (l: LedgerRow) => boolean): LedgerRow | null => {
    const hit = ledger.find((l) => !used.has(l.id) && pred(l));
    if (hit) used.add(hit.id);
    return hit ?? null;
  };

  // 轉帳不能配到刷卡：否則同金額的刷卡會把漏記的轉帳蓋掉
  const fits = (b: BankRow, l: LedgerRow) => !(l.card && isTransfer(b));

  const unmatched: typeof rows = [];
  const pass = (list: typeof rows, fn: (b: (typeof rows)[number]) => boolean) => list.filter((b) => !fn(b));
  let matched = 0;
  let pending = rows;

  // 0. 同一天刷卡扣款又退回：互相抵銷。先抽掉，免得退款的小額手續費去配到別筆
  const refunded: typeof rows = [];
  for (const back of pending.filter((b) => b.direction === '轉入' && FOREIGN_CARD.test(b.summary ?? ''))) {
    const out = pending.find(
      (b) => b.direction === '轉出' && b.date === back.date && b.amount === back.amount && FOREIGN_CARD.test(b.summary ?? '') && !refunded.includes(b),
    );
    if (!out) continue;
    refunded.push(out, back);
    matched += 2;
  }
  pending = pending.filter((b) => !refunded.includes(b));

  // 1. 日期、方向、金額完全一致
  pending = pass(pending, (b) => !!take((l) => fits(b, l) && l.date === b.date && l.dir === b.direction && l.amount === b.amount) && ++matched > 0);
  // 2. 日期差一天
  pending = pass(pending, (b) => !!take((l) => fits(b, l) && l.dir === b.direction && l.amount === b.amount && Math.abs(Date.parse(l.date) - Date.parse(b.date)) <= 86_400_000) && ++matched > 0);
  // 3. 刷卡：消費日在入帳日前 2～4 天
  pending = pass(
    pending,
    (b) =>
      b.direction === '轉出' &&
      !!take((l) => fits(b, l) && l.card && l.dir === '轉出' && l.amount === b.amount && l.date < b.date && l.date >= addDays(b.date, -4)) &&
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
  // 5. 刷卡隔更久才入帳（週末）
  const earlierCard = (b: { date: string }, l: LedgerRow) =>
    l.card && l.dir === '轉出' && l.date <= b.date && l.date >= addDays(b.date, -CARD_MAX_DAYS);
  pending = pass(pending, (b) => b.direction === '轉出' && !!take((l) => fits(b, l) && earlierCard(b, l) && l.amount === b.amount) && ++matched > 0);

  const amountDiffs: ReconcileResult['amountDiffs'] = [];
  const addDiff = (l: LedgerRow, bankAmount: number, reason: string) => {
    if (bankAmount !== l.amount) {
      amountDiffs.push({ id: l.id, date: l.date, label: l.label, ledgerAmount: l.amount, bankAmount, diff: bankAmount - l.amount, reason });
    }
  };
  // 6. 海外刷卡：授權約是實扣的 1.05 倍（實測 63/60、103/98、240/229、348/332、263/250）；同一天剩下的小額「DB 卡」是手續費（約 1.5%）
  const takeForeign = (b: (typeof rows)[number]) => {
    const near = ledger
      .filter((l) => !used.has(l.id) && earlierCard(b, l) && b.amount >= l.amount * 0.92 && b.amount <= l.amount * 0.98)
      .sort((x, y) => Math.abs(x.amount - b.amount * 1.05) - Math.abs(y.amount - b.amount * 1.05));
    return near.length ? take((l) => l.id === near[0].id) : null;
  };
  const foreign = pending.filter((b) => b.direction === '轉出' && FOREIGN_CARD.test(b.summary ?? '')).sort((a, b) => b.amount - a.amount);
  const done = new Set<(typeof rows)[number]>();
  for (const b of foreign) {
    if (done.has(b)) continue;
    const l = takeForeign(b);
    if (!l) continue;
    done.add(b);
    matched += 1;
    const fee = foreign.find((f) => !done.has(f) && f.date === b.date && f.amount <= Math.ceil(b.amount * 0.02));
    if (fee) {
      done.add(fee);
      matched += 1;
    }
    addDiff(l, b.amount + (fee?.amount ?? 0), '海外刷卡實扣（含手續費）');
  }
  for (const b of refunded.filter((r) => r.direction === '轉出').sort((x, y) => y.amount - x.amount)) {
    const l = takeForeign(b);
    if (l) addDiff(l, 0, '刷卡已退回');
  }

  // 7. 捷運：刷卡當下只授權 1 元，之後才扣整天車資
  for (const b of pending) {
    if (done.has(b) || b.direction !== '轉出' || !TRANSIT.test(b.summary ?? '')) continue;
    const l = take((x) => earlierCard(b, x) && x.amount === 1 && TRANSIT.test(x.label));
    if (!l) continue;
    done.add(b);
    matched += 1;
    addDiff(l, b.amount, '捷運實際車資');
  }
  pending = pending.filter((b) => !done.has(b));

  // 8. 使用者在 App 按「對帳」補的餘額校正：同方向同金額、在入帳日當天到 7 天內，就是已經補過
  const adjustments = txs.filter((t) => !t.deletedAt && t.type === 'adjustment' && t.accountId === 'bank');
  const usedAdjustments = new Set<string>();
  pending = pass(pending, (b) => {
    const signed = b.direction === '轉入' ? b.amount : -b.amount;
    const hit = adjustments.find((t) => {
      const d = taipeiDate(t.occurredAt);
      return !usedAdjustments.has(t.id) && Math.round(t.amount) === signed && d >= b.date && d <= addDays(b.date, 7);
    });
    if (!hit) return false;
    usedAdjustments.add(hit.id);
    matched += 1;
    return true;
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

  if (amountDiffs.length) notes.push('amountDiffs 是帳本已經有、但金額和銀行實扣不同的刷卡；補差額時 diff 正數送支出、負數送收入，不要整筆重記。');

  const cutoff = addDays(to, -4);
  const ledgerOnly = ledger
    .filter((l) => !used.has(l.id) && l.date >= from && l.date <= to)
    .map((l) => ({ id: l.id, date: l.date, direction: l.dir, amount: l.amount, label: l.label, maybePending: l.date > cutoff }));
  if (ledgerOnly.some((l) => l.maybePending)) notes.push('標記 maybePending 的帳本紀錄離明細結尾不到 4 天，可能只是銀行還沒入帳。');

  return { range: { from, to }, bankRows: rows.length, matched, bankOnly, ledgerOnly, amountDiffs, notes };
}
