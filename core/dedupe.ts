import { ACCOUNT_CHANGE_TITLE_ONLY } from './parsers';
import { diffDays, minutesBetween, taipeiDate } from './time';
import type {
  AccountId,
  EventSource,
  MergedMetadata,
  ParsedEvent,
  ParsedSnapshot,
  Payee,
  PayMethod,
  Transaction,
} from './types';

/** Wallet + e.Fingo for the same purchase may arrive up to this far apart. */
export const PAIR_WINDOW_MIN = 30;
/** Same source + identical text within this window = iOS fired the automation twice. */
export const REPEAT_WINDOW_SEC = 10;

export interface IncomingEvent {
  id: string;
  parsed: ParsedEvent;
  /** Text used for repeat detection (already normalised). */
  fingerprint: string;
  receivedAt: string;
}

export interface RecentEvent {
  id: string;
  source: EventSource;
  fingerprint: string;
  receivedAt: string;
  transactionId: string | null;
}

export type IngestDecision =
  | { action: 'discard'; reason: string }
  | { action: 'duplicate'; reason: string; transactionId: string | null }
  | {
      action: 'merge';
      reason: string;
      transactionId: string;
      patch: Partial<Transaction>;
      /** Bank-side total minus transfer principal: a fee to book separately (transfers only). */
      fee?: number;
    }
  | { action: 'create'; reason: string; transaction: Transaction };

export interface DecideInput {
  event: IncomingEvent;
  /** Events received in the last minute or so (for repeat detection). */
  recentEvents: RecentEvent[];
  /** Non-deleted transactions within ±PAIR_WINDOW_MIN of the event. */
  candidates: Transaction[];
  /** Transaction already holding this event's idempotency key, if any. */
  keyMatch: Transaction | null;
  payees: Payee[];
  /** Older transactions, used to learn categories from merchant names. */
  history: Transaction[];
  newTransactionId: string;
  now: string;
}

export function idempotencyKeyFor(p: ParsedEvent): string | null {
  if (p.source === 'transfer_page' && p.timeSource === 'absolute' && p.amount) {
    return `tp:${p.kind}:${p.occurredAt}|${p.amount}|${p.payeeSuffix ?? ''}`;
  }
  return null;
}

export function snapshotOf(event: IncomingEvent): ParsedSnapshot {
  return {
    eventId: event.id,
    source: event.parsed.source,
    amount: event.parsed.amount ?? 0,
    merchant: event.parsed.merchant,
    occurredAt: event.parsed.occurredAt,
  };
}

const CATEGORY_RULES: Array<[RegExp, string]> = [
  [/(7-?ELEVEN|統一超商|全家|FamilyMart|萊爾富|Hi-?Life|OK\s?mart|來來超商)/i, '超商'],
  [/(星巴克|Starbucks|路易莎|Louisa|50嵐|清心|可不可|麻古|迷客夏|CoCo|五十嵐|茶湯會|龜記|得正|大苑子|cama|咖啡|飲料|茶)/i, '飲料'],
  [/(麥當勞|McDonald|肯德基|KFC|摩斯|MOS|漢堡王|Burger King|Subway|頂呱呱|拿坡里|必勝客|達美樂)/i, '速食'],
  [/(全聯|家樂福|Carrefour|好市多|Costco|美廉社|愛買|大潤發)/i, '超市'],
  [/(中油|台塑石油|全國加油|加油站|台鐵|高鐵|捷運|Uber|悠遊|一卡通|iPASS|計程車|停車)/i, '交通'],
  [/(屈臣氏|Watsons|康是美|Cosmed|寶雅|POYA|藥局|樂家康)/i, '日用品'],
  [/(Netflix|Spotify|Apple\.com|iCloud|YouTube|Disney|Google)/i, '訂閱'],
  [/(Uber\s?Eats|foodpanda|熊貓)/i, '外送'],
];

export function guessCategory(merchant: string | null, history: Transaction[]): string | null {
  if (!merchant) return null;
  const learned = history.find((t) => t.merchant === merchant && t.category && !t.deletedAt);
  if (learned) return learned.category;
  for (const [re, cat] of CATEGORY_RULES) if (re.test(merchant)) return cat;
  return null;
}

function blankTx(id: string, now: string): Transaction {
  return {
    id,
    amount: 0,
    type: 'expense',
    method: 'other',
    category: null,
    merchant: null,
    note: null,
    accountId: 'bank',
    toAccountId: null,
    payeeId: null,
    frontendSlot: null,
    bankSlot: null,
    idempotencyKey: null,
    isLocked: false,
    mergedMetadata: null,
    timeSource: 'manual',
    affectsBudget: true,
    isAdvance: false,
    deletedAt: null,
    occurredAt: now,
    createdAt: now,
  };
}

function closest(event: IncomingEvent, list: Transaction[]): Transaction | null {
  let best: Transaction | null = null;
  let bestDiff = Infinity;
  for (const t of list) {
    const d = minutesBetween(t.occurredAt, event.parsed.occurredAt);
    if (d < bestDiff) {
      best = t;
      bestDiff = d;
    }
  }
  return best;
}

/** Interbank transfer fees 玉山 adds on top of the principal in its account-change notification. */
const TYPICAL_TRANSFER_FEES = [10, 15];

/**
 * Two records of a transfer that both carry an exact bank timestamp but at different
 * seconds are two different transfers, however alike they look.
 */
function differentAbsoluteTimes(t: Transaction, p: ParsedEvent): boolean {
  return (
    t.timeSource === 'absolute' &&
    p.timeSource === 'absolute' &&
    Math.abs(Date.parse(t.occurredAt) - Date.parse(p.occurredAt)) > 1000
  );
}

/**
 * Fee already booked for a transfer (its fee transaction is keyed `fee:<transferId>`).
 */
function linkedFee(t: Transaction, candidates: Transaction[]): number {
  const f = candidates.find((c) => !c.deletedAt && c.idempotencyKey === `fee:${t.id}`);
  return f ? f.amount : 0;
}

/**
 * Bank notification amounts include the transfer fee; screenshots show principal and fee
 * apart. Returns the fee that explains the gap (0 when the amounts are equal), or null
 * when the two cannot be the same transfer.
 */
function transferFeeGap(t: Transaction, p: ParsedEvent, candidates: Transaction[]): number | null {
  if (!p.amount) return null;
  if (t.amount === p.amount) return 0;
  if (p.kind !== 'transfer_out') return null;
  const bankSide = p.source === 'transfer_page' ? t : null;
  const bankTotal = bankSide ? t.amount : p.amount;
  const principal = bankSide ? p.amount : t.amount;
  const gap = bankTotal - principal;
  if (gap <= 0) return null;
  const knownFee = bankSide ? p.fee ?? 0 : linkedFee(t, candidates);
  if (knownFee > 0) return knownFee === gap ? gap : null;
  return TYPICAL_TRANSFER_FEES.includes(gap) ? gap : null;
}

/** ATM 跨行提款手續費. */
const ATM_FEES = [0, 5];
/** 刷卡請款最晚約 10 天後才入帳（遇到週末會更久）。 */
const CARD_SETTLEMENT_MAX_DAYS = 10;

function isAtmPair(atm: Transaction, dir: 'transfer_in' | 'transfer_out', amount: number, at: string): boolean {
  if (atm.deletedAt || atm.type !== 'transfer' || minutesBetween(atm.occurredAt, at) > PAIR_WINDOW_MIN) return false;
  return dir === 'transfer_in'
    ? atm.toAccountId === 'bank' && atm.amount === amount
    : atm.accountId === 'bank' && ATM_FEES.includes(amount - atm.amount);
}

/**
 * A title-only 帳戶異動 push says how much moved but not why. Before booking it as a transfer,
 * rule out an ATM record the user already made, and a late card settlement (phone was offline
 * during the 13:00 batch), which looks identical to a transfer of the same amount.
 */
export function resolveAccountChange(p: ParsedEvent, transactions: Transaction[]): ParsedEvent {
  if (p.reason !== ACCOUNT_CHANGE_TITLE_ONLY || !p.amount) return p;
  if (p.kind !== 'transfer_in' && p.kind !== 'transfer_out') return p;
  const { kind, amount } = p;
  if (transactions.some((t) => isAtmPair(t, kind, amount, p.occurredAt))) {
    return { ...p, kind: 'ignored', reason: '這筆是剛才記過的 ATM 存提款，已略過避免重複' };
  }
  if (kind === 'transfer_in') return p;
  const day = taipeiDate(p.occurredAt);
  const card = transactions.find((t) => {
    if (t.deletedAt || t.type !== 'expense' || t.accountId !== 'bank' || t.amount !== amount) return false;
    if (t.method !== 'debit_card' && t.method !== 'apple_pay') return false;
    const age = diffDays(taipeiDate(t.occurredAt), day);
    return age >= 1 && age <= CARD_SETTLEMENT_MAX_DAYS;
  });
  if (!card) return p;
  return {
    ...p,
    kind: 'unknown',
    confidence: 'low',
    reason: `和 ${taipeiDate(card.occurredAt).slice(5)} 的刷卡同為 $${amount}，可能是刷卡請款，沒有自動記；是轉帳請手動補`,
  };
}

/** The push arrived first and was booked as a transfer; the user then records the same money as an ATM transaction. */
export function findAtmNotification(atm: Transaction, transactions: Transaction[]): Transaction | null {
  const dir = atm.accountId === 'bank' ? 'transfer_out' : 'transfer_in';
  const type = dir === 'transfer_out' ? 'expense' : 'income';
  return (
    transactions.find(
      (t) =>
        !t.deletedAt &&
        t.type === type &&
        t.method === 'bank_transfer' &&
        t.bankSlot === 'efingo_push' &&
        t.frontendSlot === null &&
        !t.payeeId &&
        isAtmPair(atm, dir, t.amount, t.occurredAt),
    ) ?? null
  );
}

function earlier(a: string, b: string): string {
  return Date.parse(a) <= Date.parse(b) ? a : b;
}

/**
 * Decide what one incoming event does to the ledger. Pure function: the caller
 * must run it under a lock (the Worker uses a Durable Object) so two events that
 * arrive in the same 100 ms can't both decide "create".
 */
export function decideIngest(input: DecideInput): IngestDecision {
  const { event, recentEvents, candidates, keyMatch, payees, history, newTransactionId, now } = input;
  const p = event.parsed;

  if (p.kind === 'otp' || p.kind === 'ignored' || p.kind === 'unknown' || !p.amount) {
    return { action: 'discard', reason: p.reason || '無法辨識' };
  }

  // Rule 0a: iOS fired the same automation twice.
  const repeat = recentEvents.find(
    (e) =>
      e.source === p.source &&
      e.fingerprint === event.fingerprint &&
      Math.abs(Date.parse(e.receivedAt) - Date.parse(event.receivedAt)) <= REPEAT_WINDOW_SEC * 1000,
  );
  if (repeat) {
    return {
      action: 'duplicate',
      reason: `${REPEAT_WINDOW_SEC} 秒內收到完全相同的通知，視為重複觸發`,
      transactionId: repeat.transactionId,
    };
  }

  // Rule 0b: same transfer screenshot captured twice (by exact idempotency key or ±3 min window).
  if (keyMatch) {
    return { action: 'duplicate', reason: '這張轉帳畫面已經記過了', transactionId: keyMatch.id };
  }
  if (p.kind === 'transfer_out' || p.kind === 'transfer_in') {
    const expectedType = p.kind === 'transfer_in' ? 'income' : 'expense';
    const incomingBankSlot = p.source === 'transfer_page' ? 'transfer_page' : 'efingo_push';
    const dupTransfer = candidates.find(
      (t) =>
        !t.deletedAt &&
        t.type === expectedType &&
        t.method === 'bank_transfer' &&
        transferFeeGap(t, p, candidates) !== null &&
        minutesBetween(t.occurredAt, p.occurredAt) <= 3 &&
        !differentAbsoluteTimes(t, p) &&
        (t.isLocked || t.bankSlot === incomingBankSlot) &&
        (!p.payeeSuffix || !t.merchant || t.merchant.includes(p.payeeSuffix)),
    );
    if (dupTransfer) {
      return {
        action: 'duplicate',
        reason: '3 分鐘內已有相同金額與對象的轉帳紀錄，已略過重複',
        transactionId: dupTransfer.id,
      };
    }
  }

  const inWindow = candidates.filter(
    (t) =>
      !t.deletedAt &&
      !t.isLocked &&
      t.type === 'expense' &&
      t.amount === p.amount &&
      minutesBetween(t.occurredAt, p.occurredAt) <= PAIR_WINDOW_MIN,
  );

  if (p.kind === 'card_spend') {
    // Rules 1 + 2: only fill an EMPTY slot on an UNLOCKED transaction.
    // A second identical purchase from the same source finds its slot taken
    // (or the transaction locked) and therefore creates a new transaction.
    const matches =
      p.source === 'wallet'
        ? inWindow.filter((t) => t.frontendSlot === null && t.bankSlot === 'efingo_push')
        : inWindow.filter(
            (t) =>
              t.bankSlot === null &&
              (t.frontendSlot === 'apple_pay' || (t.frontendSlot === 'manual' && t.method === 'debit_card')),
          );
    const target = closest(event, matches);
    if (target) {
      const meta: MergedMetadata = { ...(target.mergedMetadata ?? {}) };
      const patch: Partial<Transaction> = { isLocked: true };
      if (p.source === 'wallet') {
        meta.frontendEvent = snapshotOf(event);
        patch.frontendSlot = 'apple_pay';
        patch.method = 'apple_pay';
        patch.merchant = target.merchant ?? p.merchant;
        patch.category = target.category ?? guessCategory(p.merchant, history);
        patch.occurredAt = earlier(target.occurredAt, p.occurredAt);
      } else {
        meta.bankEvent = snapshotOf(event);
        patch.bankSlot = 'efingo_push';
      }
      patch.mergedMetadata = meta;
      return {
        action: 'merge',
        reason: p.source === 'wallet' ? '與玉山通知合併為同一筆（補上商店名稱）' : '與 Apple Pay 合併為同一筆',
        transactionId: target.id,
        patch,
      };
    }

    const tx = blankTx(newTransactionId, now);
    tx.amount = p.amount;
    tx.occurredAt = p.occurredAt;
    tx.timeSource = p.timeSource;
    tx.accountId = 'bank';
    if (p.source === 'wallet') {
      tx.method = 'apple_pay';
      tx.frontendSlot = 'apple_pay';
      tx.merchant = p.merchant;
      tx.category = guessCategory(p.merchant, history);
      tx.mergedMetadata = { frontendEvent: snapshotOf(event) };
    } else {
      // Could be a physical card, or Apple Pay whose wallet event hasn't arrived yet.
      tx.method = 'debit_card';
      tx.bankSlot = 'efingo_push';
      tx.mergedMetadata = { bankEvent: snapshotOf(event) };
    }
    return { action: 'create', reason: p.source === 'wallet' ? 'Apple Pay 新消費' : '金融卡新消費', transaction: tx };
  }

  // transfer_in (incoming bank transfer / income)
  const payee = p.payeeSuffix ? payees.find((x) => x.accountSuffix === p.payeeSuffix) ?? null : null;
  const key = idempotencyKeyFor(p);

  if (p.kind === 'transfer_in') {
    const manualIncome = candidates.find(
      (t) =>
        !t.deletedAt &&
        t.type === 'income' &&
        t.accountId === 'bank' &&
        t.bankSlot === null &&
        t.amount === p.amount &&
        minutesBetween(t.occurredAt, p.occurredAt) <= PAIR_WINDOW_MIN,
    );
    if (manualIncome) {
      const meta: MergedMetadata = { ...(manualIncome.mergedMetadata ?? {}), bankEvent: snapshotOf(event) };
      const patch: Partial<Transaction> = {
        isLocked: true,
        bankSlot: p.source === 'transfer_page' ? 'transfer_page' : 'efingo_push',
        mergedMetadata: meta,
      };
      if (p.timeSource === 'absolute') {
        patch.occurredAt = p.occurredAt;
        patch.timeSource = 'absolute';
      }
      return { action: 'merge', reason: '與手動記的收入合併為同一筆', transactionId: manualIncome.id, patch };
    }
    const inLabel =
      p.merchant ??
      (payee ? `轉入：${payee.displayName}` : p.payeeSuffix ? `轉入 (****${p.payeeSuffix})` : '轉帳收入');
    const tx = blankTx(newTransactionId, now);
    tx.type = 'income';
    tx.amount = p.amount;
    tx.method = 'bank_transfer';
    tx.accountId = 'bank';
    tx.bankSlot = p.source === 'transfer_page' ? 'transfer_page' : 'efingo_push';
    tx.occurredAt = p.occurredAt;
    tx.timeSource = p.timeSource;
    tx.idempotencyKey = key;
    tx.payeeId = payee?.id ?? null;
    tx.merchant = inLabel;
    tx.category = '轉帳收入';
    tx.isLocked = true;
    tx.mergedMetadata = { bankEvent: snapshotOf(event) };
    return {
      action: 'create',
      reason: inLabel,
      transaction: tx,
    };
  }

  // transfer_out (amounts may differ by the fee: bank notifications include it, screenshots don't)
  const transferMatches = candidates.filter(
    (t) =>
      !t.deletedAt &&
      !t.isLocked &&
      t.type === 'expense' &&
      transferFeeGap(t, p, candidates) !== null &&
      minutesBetween(t.occurredAt, p.occurredAt) <= PAIR_WINDOW_MIN &&
      !differentAbsoluteTimes(t, p) &&
      t.method === 'bank_transfer' &&
      ((t.frontendSlot === 'manual' && t.bankSlot === null) ||
        (t.bankSlot !== null && t.bankSlot !== (p.source === 'transfer_page' ? 'transfer_page' : 'efingo_push'))),
  );
  const target = closest(event, transferMatches);
  const label =
    payee
      ? payee.displayName
      : p.merchant && p.payeeSuffix
      ? `轉帳給 ${p.merchant} (****${p.payeeSuffix})`
      : p.payeeSuffix
      ? `轉帳給 ****${p.payeeSuffix}`
      : p.merchant
      ? `轉帳給 ${p.merchant}`
      : '轉帳';

  if (target) {
    const meta: MergedMetadata = { ...(target.mergedMetadata ?? {}), bankEvent: snapshotOf(event) };
    const patch: Partial<Transaction> = { isLocked: true, mergedMetadata: meta };
    if (target.bankSlot === null) patch.bankSlot = p.source === 'transfer_page' ? 'transfer_page' : 'efingo_push';
    if (p.timeSource === 'absolute') {
      patch.occurredAt = p.occurredAt;
      patch.timeSource = 'absolute';
    }
    if (key) patch.idempotencyKey = key;
    if (payee && !target.payeeId) {
      patch.payeeId = payee.id;
      patch.merchant = payee.displayName;
      patch.category = target.category ?? payee.defaultCategory;
    } else if (!target.merchant) {
      patch.merchant = label;
    }
    const fee = transferFeeGap(target, p, candidates) ?? 0;
    // Keep the principal on the transfer; the gap becomes its own fee transaction.
    if (fee > 0 && p.source === 'transfer_page') patch.amount = p.amount;
    const hasFee = linkedFee(target, candidates) > 0;
    return {
      action: 'merge',
      reason: '與已記錄的轉帳合併為同一筆',
      transactionId: target.id,
      patch,
      ...(fee > 0 && !hasFee ? { fee } : {}),
    };
  }

  const tx = blankTx(newTransactionId, now);
  tx.amount = p.amount;
  tx.method = 'bank_transfer';
  tx.accountId = 'bank';
  tx.bankSlot = p.source === 'transfer_page' ? 'transfer_page' : 'efingo_push';
  tx.occurredAt = p.occurredAt;
  tx.timeSource = p.timeSource;
  tx.idempotencyKey = key;
  tx.payeeId = payee?.id ?? null;
  tx.merchant = label;
  tx.category = payee?.defaultCategory ?? '轉帳';
  tx.mergedMetadata = { bankEvent: snapshotOf(event) };
  return {
    action: 'create',
    reason: payee ? `轉帳給 ${payee.displayName}` : p.payeeSuffix ? '轉帳給新對象（可在 App 內命名）' : '轉帳',
    transaction: tx,
  };
}

/**
 * "✂️ 我真的買了兩次" — undo an automatic merge. Both halves are locked so the
 * engine will never merge them again.
 */
export function splitTransaction(
  tx: Transaction,
  newId: string,
  now: string,
): { updated: Transaction; created: Transaction } | null {
  const meta = tx.mergedMetadata;
  if (!meta?.frontendEvent || !meta?.bankEvent) return null;
  const updated: Transaction = {
    ...tx,
    bankSlot: null,
    isLocked: true,
    amount: meta.frontendEvent.amount || tx.amount,
    occurredAt: meta.frontendEvent.occurredAt,
    mergedMetadata: { frontendEvent: meta.frontendEvent },
  };
  const created: Transaction = {
    ...tx,
    id: newId,
    frontendSlot: null,
    method: tx.method === 'bank_transfer' ? 'bank_transfer' : 'debit_card',
    merchant: tx.method === 'bank_transfer' ? tx.merchant : null,
    category: tx.method === 'bank_transfer' ? tx.category : null,
    idempotencyKey: null,
    isLocked: true,
    amount: meta.bankEvent.amount || tx.amount,
    occurredAt: meta.bankEvent.occurredAt,
    mergedMetadata: { bankEvent: meta.bankEvent },
    createdAt: now,
  };
  return { updated, created };
}

export interface ManualInput {
  id: string;
  amount: number;
  method: Exclude<PayMethod, 'atm' | 'other'>;
  category?: string | null;
  merchant?: string | null;
  note?: string | null;
  payeeId?: string | null;
  occurredAt: string;
  now: string;
}

/**
 * Manual entry. Debit-card / transfer entries stay UNLOCKED so that if the
 * bank notification shows up later it merges instead of double counting.
 */
export function createManualExpense(input: ManualInput): Transaction {
  const tx = blankTx(input.id, input.now);
  tx.amount = input.amount;
  tx.method = input.method;
  tx.accountId = input.method === 'cash' ? 'cash' : 'bank';
  tx.category = input.category ?? null;
  tx.merchant = input.merchant ?? null;
  tx.note = input.note ?? null;
  tx.payeeId = input.payeeId ?? null;
  tx.occurredAt = input.occurredAt;
  tx.timeSource = 'manual';
  const pairable = input.method === 'debit_card' || input.method === 'bank_transfer';
  tx.frontendSlot = pairable ? 'manual' : null;
  tx.isLocked = !pairable;
  return tx;
}

export function createIncome(id: string, amount: number, accountId: AccountId, note: string | null, at: string): Transaction {
  const tx = blankTx(id, at);
  tx.type = 'income';
  tx.amount = amount;
  tx.accountId = accountId;
  tx.note = note;
  tx.category = '收入';
  tx.isLocked = true;
  tx.occurredAt = at;
  return tx;
}

/** ATM withdraw (bank -> cash) or deposit (cash -> bank). Never counted as spending. */
export function createAtm(
  ids: { transfer: string; fee: string },
  direction: 'withdraw' | 'deposit',
  amount: number,
  fee: number,
  at: string,
): Transaction[] {
  const t = blankTx(ids.transfer, at);
  t.type = 'transfer';
  t.method = 'atm';
  t.amount = amount;
  t.accountId = direction === 'withdraw' ? 'bank' : 'cash';
  t.toAccountId = direction === 'withdraw' ? 'cash' : 'bank';
  t.merchant = direction === 'withdraw' ? 'ATM 提款' : 'ATM 存款';
  t.category = '內部移轉';
  t.isLocked = true;
  t.occurredAt = at;
  const out = [t];
  if (fee > 0) {
    const f = blankTx(ids.fee, at);
    f.amount = fee;
    f.method = 'bank_transfer';
    f.accountId = 'bank';
    f.merchant = 'ATM 跨行手續費';
    f.category = '手續費';
    f.isLocked = true;
    f.occurredAt = at;
    out.push(f);
  }
  return out;
}

/** Idempotency key of the fee transaction attached to a transfer, so re-scans never double count it. */
export function transferFeeKey(transferTxId: string): string {
  return `fee:${transferTxId}`;
}

/**
 * 轉帳手續費 detected on a transfer result screen. Booked as its own locked bank expense
 * (method 'other' so it is never paired with / deduped against real transfers).
 */
export function createTransferFee(id: string, transfer: Transaction, fee: number, now: string): Transaction {
  const f = blankTx(id, now);
  f.amount = fee;
  f.method = 'other';
  f.accountId = 'bank';
  f.merchant = '轉帳手續費';
  f.category = '手續費';
  f.note = transfer.merchant ? `${transfer.merchant} 的手續費` : null;
  f.idempotencyKey = transferFeeKey(transfer.id);
  f.timeSource = transfer.timeSource;
  f.isLocked = true;
  f.occurredAt = transfer.occurredAt;
  return f;
}

/**
 * ⚖️ Reconcile: make `accountId` equal `actual` by adding one adjustment.
 * `affectsBudget` decides whether an unexplained loss eats this month's budget.
 */
export function createAdjustment(
  id: string,
  accountId: AccountId,
  currentBalance: number,
  actual: number,
  affectsBudget: boolean,
  at: string,
): Transaction | null {
  const delta = Math.round((actual - currentBalance) * 100) / 100;
  if (delta === 0) return null;
  const tx = blankTx(id, at);
  tx.type = 'adjustment';
  tx.amount = delta;
  tx.accountId = accountId;
  tx.merchant = delta < 0 ? '對帳：未記錄支出' : '對帳：未記錄收入';
  tx.category = delta < 0 ? '未歸類支出' : '未歸類收入';
  tx.affectsBudget = affectsBudget;
  tx.isLocked = true;
  tx.occurredAt = at;
  return tx;
}
