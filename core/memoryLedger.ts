import {
  createAdjustment,
  createIncome,
  createManualExpense,
  createTransferFee,
  decideIngest,
  idempotencyKeyFor,
  findAtmNotification,
  PAIR_WINDOW_MIN,
  resolveAccountChange,
  splitTransaction,
  transferFeeKey,
} from './dedupe';
import type { IngestDecision, RecentEvent } from './dedupe';
import { computeBalances, dueSubscriptions, matchSubscription } from './ledger';
import { guessSource, maskSensitiveText, normalizeRawInput, normalizeText, parseEvent } from './parsers';
import type { RawInput } from './parsers';
import { buildSummary, confirmationText } from './summary';
import type { DashboardSummary } from './summary';
import { diffDays, taipeiDate } from './time';
import { DEFAULT_SETTINGS } from './types';
import type {
  AccountId,
  DebtDirection,
  DebtRecord,
  DebtSettlement,
  EventSource,
  ParsedEvent,
  Payee,
  Settings,
  Subscription,
  Transaction,
} from './types';

export interface StoredEvent {
  id: string;
  source: EventSource;
  /** null for OTP: never stored. */
  rawText: string | null;
  fingerprint: string;
  receivedAt: string;
  parsed: ParsedEvent;
  transactionId: string | null;
  status: 'new_tx' | 'merged' | 'duplicate' | 'discarded_otp' | 'ignored' | 'parse_failed';
  reason: string;
}

export interface LedgerData {
  settings: Settings;
  transactions: Transaction[];
  events: StoredEvent[];
  payees: Payee[];
  subscriptions: Subscription[];
  debts?: DebtRecord[];
}

export interface IngestResult {
  status: StoredEvent['status'];
  reason: string;
  transaction: Transaction | null;
  message: string;
  summary: DashboardSummary;
}

export function emptyLedger(): LedgerData {
  return {
    settings: { ...DEFAULT_SETTINGS },
    transactions: [],
    events: [],
    payees: [],
    subscriptions: [],
    debts: [],
  };
}

let counter = 0;
export function uuid(): string {
  // RFC4122-ish v4. Good enough for client-generated ids.
  counter = (counter + 1) % 0xffff;
  const hex = (n: number) =>
    Array.from({ length: n }, () => Math.floor(Math.random() * 16).toString(16)).join('');
  return `${hex(8)}-${hex(4)}-4${hex(3)}-${'89ab'[Math.floor(Math.random() * 4)]}${hex(3)}-${hex(8)}${counter
    .toString(16)
    .padStart(4, '0')}`;
}

export function fingerprintOf(rawInput: RawInput): string {
  const raw = normalizeRawInput(rawInput);
  const t = normalizeText(raw.text ?? '');
  return t || `${raw.merchant ?? ''}|${raw.amount ?? ''}`;
}

export function statusOf(decision: IngestDecision, parsed: ParsedEvent): StoredEvent['status'] {
  switch (decision.action) {
    case 'create':
      return 'new_tx';
    case 'merge':
      return 'merged';
    case 'duplicate':
      return 'duplicate';
    default:
      if (parsed.kind === 'otp') return 'discarded_otp';
      if (parsed.kind === 'ignored') return 'ignored';
      return 'parse_failed';
  }
}

function cleanShortLabel(label: string | null | undefined, fallback: string): string {
  if (!label) return fallback;
  const oneLine = label.replace(/\s+/g, ' ').trim();
  if (!oneLine) return fallback;
  return oneLine.length > 18 ? `${oneLine.slice(0, 18)}…` : oneLine;
}

export function messageFor(decision: IngestDecision, tx: Transaction | null, summary: DashboardSummary): string {
  if (decision.action === 'discard') {
    const cleanReason = decision.reason.replace(/\s+/g, ' ').trim().slice(0, 48);
    return `⚠️ 未入帳：${cleanReason}`;
  }
  if (decision.action === 'duplicate') return confirmationText(`↩️ 已略過重複：${decision.reason}`, summary);
  const label = tx ? cleanShortLabel(tx.merchant ?? tx.category, tx.method === 'bank_transfer' ? '轉帳' : '消費') : '';
  const sign = tx?.type === 'income' ? '+$' : '$';
  const what = tx ? `${label} ${sign}${Math.round(tx.amount)}` : '';
  const prefix = decision.action === 'merge' ? `🔗 已合併 ${what}` : `✅ 已記 ${what}`;
  return confirmationText(prefix, summary);
}

/** The $2026 date-as-amount misreads all happened before this; a real $2,026 transfer after it is kept. */
const YEAR_MISREAD_FIXED_AT = Date.parse('2026-11-10T00:00:00.000Z');
const beforeYearFix = (iso: string) => Date.parse(iso) < YEAR_MISREAD_FIXED_AT;

/**
 * Self-healing sanitizer: repairs or removes corrupted historical transactions/events
 * caused by earlier OCR digit concatenation (> 10,000,000), lock-screen clock time (10:29 -> $1029),
 * or date-year false positives (2026/10/24 -> $2026). Also clears idempotencyKey on soft-deleted
 * transactions so deleted items in Trash never block re-scanning a screenshot.
 */
export function sanitizeLedgerData(data: LedgerData): LedgerData {
  const ownSuffix = data.settings?.ownAccountSuffix ?? '83151';
  const repairedTxs: Transaction[] = [];
  const seenTransferKeys = new Set<string>();

  for (const tx of data.transactions ?? []) {
    // Never let a soft-deleted transaction hold an idempotencyKey that blocks new scans
    if (tx.deletedAt) {
      if (tx.amount === 2026 && tx.method === 'bank_transfer' && tx.merchant === '轉帳' && beforeYearFix(tx.createdAt)) {
        continue;
      }
      repairedTxs.push({ ...tx, idempotencyKey: null });
      continue;
    }

    // 1. Remove false-positive lock-screen clock capture ("星期一\n晚上10:29" -> $1029)
    if (tx.amount === 1029 && tx.merchant && /星期[一二三四五六日天][\s\S]*10:29/.test(tx.merchant)) {
      continue;
    }

    // 2. Repair false-positive $2026 / $2040 capture from 7717 ("網路非約轉帳\n2026/10/24...")
    if (
      tx.id === 'b169f5c1-1aae-49b8-b64f-480b75440002' ||
      tx.id === 'e7441264-5368-4c75-8edf-b5f045b20002' ||
      (tx.amount === 2026 && tx.method === 'bank_transfer' && tx.merchant === '轉帳' && beforeYearFix(tx.createdAt))
    ) {
      // Soft-delete the old transaction ID so already-installed Apps hide it via ct.deletedAt
      repairedTxs.push({
        ...tx,
        deletedAt: tx.deletedAt ?? '2026-10-30T15:58:00.000Z',
        idempotencyKey: null,
      });
      const matchingEv = (data.events ?? []).find(
        (e) => e.rawText && /網路非約轉帳[\s\S]*轉帳給此帳號/.test(e.rawText),
      );
      if (matchingEv?.rawText) {
        const reparsed = parseEvent('transfer_page', { text: matchingEv.rawText }, tx.createdAt, ownSuffix);
        const baseKey = idempotencyKeyFor(reparsed);
        if (reparsed.kind === 'transfer_in' && reparsed.amount && (!baseKey || !seenTransferKeys.has(baseKey))) {
          if (baseKey) seenTransferKeys.add(baseKey);
          repairedTxs.push({
            ...tx,
            id: 'tx-7717-income-500',
            type: 'income',
            amount: reparsed.amount,
            method: 'bank_transfer',
            category: '轉帳收入',
            merchant: reparsed.merchant ?? '轉帳收入',
            bankSlot: 'transfer_page',
            idempotencyKey: baseKey ? `${baseKey}#7717` : null,
            isLocked: true,
            deletedAt: null,
            occurredAt: reparsed.occurredAt,
            timeSource: reparsed.timeSource,
          });
        }
      }
      continue;
    }

    // 3. Repair or drop astronomically large OCR digit-concatenation bugs (e.g. 1.032e+42).
    //    Adjustments are signed (negative = reconcile down), so only their magnitude is checked.
    const isBadAmount =
      tx.type === 'adjustment'
        ? !Number.isFinite(tx.amount) || tx.amount === 0 || Math.abs(tx.amount) > 10_000_000
        : !Number.isFinite(tx.amount) || tx.amount <= 0 || tx.amount > 10_000_000;
    if (isBadAmount) {
      if (tx.merchant && /(轉帳金額|轉入對象|交易成功)/.test(tx.merchant)) {
        const reparsed = parseEvent('transfer_page', { text: tx.merchant }, tx.createdAt, ownSuffix);
        if (reparsed.kind === 'transfer_out' && reparsed.amount && reparsed.amount <= 10_000_000) {
          const key = idempotencyKeyFor(reparsed) ?? `${reparsed.amount}|${reparsed.payeeSuffix ?? ''}`;
          if (seenTransferKeys.has(key)) continue;
          seenTransferKeys.add(key);
          const label = reparsed.payeeSuffix ? `轉帳給 ****${reparsed.payeeSuffix}` : '轉帳';
          repairedTxs.push({
            ...tx,
            amount: reparsed.amount,
            method: 'bank_transfer',
            category: '轉帳',
            merchant: label,
            frontendSlot: null,
            bankSlot: 'transfer_page',
            idempotencyKey: idempotencyKeyFor(reparsed),
            occurredAt: reparsed.occurredAt,
            timeSource: reparsed.timeSource,
          });
        }
      }
      continue;
    }
    if (tx.idempotencyKey) {
      const baseKey = tx.idempotencyKey.split('#')[0];
      if (seenTransferKeys.has(baseKey)) continue;
      seenTransferKeys.add(baseKey);
      seenTransferKeys.add(tx.idempotencyKey);
    }
    repairedTxs.push(tx);
  }

  // 4. Recover any valid 'new_tx' transfer_page event whose transaction was accidentally dropped by the old idempotencyKey bug
  const activeTxIds = new Set(repairedTxs.map((t) => t.id));
  for (const ev of data.events ?? []) {
    if (
      ev.status === 'new_tx' &&
      ev.transactionId &&
      !activeTxIds.has(ev.transactionId) &&
      ev.parsed?.source === 'transfer_page' &&
      (ev.parsed.kind === 'transfer_out' || ev.parsed.kind === 'transfer_in') &&
      ev.parsed.amount &&
      ev.parsed.amount !== 2026 &&
      ev.parsed.amount <= 10_000_000
    ) {
      const key = idempotencyKeyFor(ev.parsed);
      if (key && seenTransferKeys.has(key)) continue;
      if (key) seenTransferKeys.add(key);
      const incoming = ev.parsed.kind === 'transfer_in';
      const label = incoming
        ? ev.parsed.merchant ?? '轉帳收入'
        : ev.parsed.payeeSuffix
        ? `轉帳給 ****${ev.parsed.payeeSuffix}`
        : '轉帳';
      repairedTxs.push({
        id: ev.transactionId,
        amount: ev.parsed.amount,
        type: incoming ? 'income' : 'expense',
        method: 'bank_transfer',
        category: incoming ? '轉帳收入' : '轉帳',
        merchant: label,
        note: null,
        accountId: 'bank',
        toAccountId: null,
        payeeId: null,
        frontendSlot: null,
        bankSlot: 'transfer_page',
        idempotencyKey: key ? `${key}#${ev.id.slice(0, 6)}` : null,
        isLocked: false,
        mergedMetadata: null,
        timeSource: ev.parsed.timeSource,
        affectsBudget: true,
        isAdvance: false,
        deletedAt: null,
        occurredAt: ev.parsed.occurredAt,
        createdAt: ev.receivedAt,
      });
      activeTxIds.add(ev.transactionId);
    }
  }

  const repairedEvents: StoredEvent[] = [];
  for (const rawEv of data.events ?? []) {
    // One-time passwords are never kept, and account numbers only as their last 5 digits.
    const safeText =
      rawEv.status === 'discarded_otp' || !rawEv.rawText ? null : maskSensitiveText(rawEv.rawText);
    const ev = safeText === rawEv.rawText ? rawEv : { ...rawEv, rawText: safeText };
    if (ev.parsed?.amount && (!Number.isFinite(ev.parsed.amount) || ev.parsed.amount > 10_000_000)) {
      continue;
    }
    if (ev.parsed?.amount === 1029 && ev.parsed?.merchant && /星期[一二三四五六日天]/.test(ev.parsed.merchant)) {
      continue;
    }
    if (ev.parsed?.amount === 2026 && ev.parsed?.source === 'efingo' && !ev.parsed?.merchant && beforeYearFix(ev.receivedAt)) {
      continue;
    }
    // 5. Recover transfers that were falsely marked 'ignored' ("轉入自己帳戶（內部移轉，不計入支出）")
    if (
      ev.status === 'ignored' &&
      (/轉入自己帳戶/.test(ev.reason ?? '') || /轉入自己帳戶/.test(ev.parsed?.reason ?? ''))
    ) {
      const reparsed = ev.rawText
        ? parseEvent('transfer_page', { text: ev.rawText }, ev.receivedAt, ownSuffix)
        : {
            ...ev.parsed,
            kind: 'transfer_out' as const,
            reason: '玉山轉帳成功畫面',
          };
      const amt = reparsed.amount ?? ev.parsed?.amount ?? null;
      if (amt && amt > 0 && amt <= 10_000_000) {
        const baseKey =
          idempotencyKeyFor(reparsed) ??
          `tp:transfer_out:${reparsed.occurredAt}|${amt}|${reparsed.payeeSuffix ?? ''}`;
        // Deduplicate repeated scans of the exact same screenshot
        if (seenTransferKeys.has(baseKey)) {
          continue;
        }
        seenTransferKeys.add(baseKey);
        const payee = reparsed.payeeSuffix
          ? (data.payees ?? []).find((x) => x.accountSuffix === reparsed.payeeSuffix) ?? null
          : null;
        const label = payee
          ? payee.displayName
          : reparsed.merchant && reparsed.payeeSuffix
          ? `轉帳給 ${reparsed.merchant} (****${reparsed.payeeSuffix})`
          : reparsed.payeeSuffix
          ? `轉帳給 ****${reparsed.payeeSuffix}`
          : reparsed.merchant
          ? `轉帳給 ${reparsed.merchant}`
          : '轉帳';
        const txId = ev.transactionId ?? `tx-repaired-${ev.id.slice(0, 8)}`;
        if (!activeTxIds.has(txId)) {
          repairedTxs.push({
            id: txId,
            amount: amt,
            type: 'expense',
            method: 'bank_transfer',
            category: payee?.defaultCategory ?? '轉帳',
            merchant: label,
            note: null,
            accountId: 'bank',
            toAccountId: null,
            payeeId: payee?.id ?? null,
            frontendSlot: null,
            bankSlot: 'transfer_page',
            idempotencyKey: baseKey,
            isLocked: false,
            mergedMetadata: null,
            timeSource: reparsed.timeSource,
            affectsBudget: true,
            isAdvance: false,
            deletedAt: null,
            occurredAt: reparsed.occurredAt,
            createdAt: ev.receivedAt,
          });
          activeTxIds.add(txId);
        }
        repairedEvents.push({
          ...ev,
          parsed: { ...reparsed, kind: 'transfer_out', amount: amt },
          transactionId: txId,
          status: 'new_tx',
          reason: label,
        });
      }
      continue;
    }
    if (ev.status === 'parse_failed' && ev.reason.length > 60) {
      repairedEvents.push({
        ...ev,
        parsed: { ...ev.parsed, merchant: null, reason: '畫面中未偵測到交易或轉帳金額' },
        reason: '畫面中未偵測到交易或轉帳金額',
      });
      continue;
    }
    repairedEvents.push(ev);
  }

  return {
    ...data,
    transactions: repairedTxs,
    events: repairedEvents,
    debts: Array.isArray(data.debts) ? data.debts : [],
  };
}

/** True when a ledger holds nothing a user could have entered. */
function hasNoRecords(d: LedgerData): boolean {
  return (
    d.transactions.length === 0 &&
    d.events.length === 0 &&
    d.subscriptions.length === 0 &&
    d.payees.length === 0 &&
    (d.debts?.length ?? 0) === 0
  );
}

/** Cloud settings, overridden only by what was really filled in on this not-yet-linked phone. */
function adoptSettings(cloud: Settings, local: Settings): Settings {
  const untouched: Settings = {
    ...DEFAULT_SETTINGS,
    monthlyBudget: 0,
    safetyFloor: 0,
    hourlyWage: 0,
    bentoPrice: 0,
  };
  const filledIn = Object.fromEntries(
    Object.entries(local).filter(([k, v]) => v !== untouched[k as keyof Settings]),
  ) as Partial<Settings>;
  return { ...cloud, ...filledIn };
}

function unionById<T extends { id: string }>(cloud: T[], local: T[]): T[] {
  const map = new Map(cloud.map((x) => [x.id, x]));
  for (const x of local) map.set(x.id, x);
  return [...map.values()];
}

/**
 * The cloud paired a second notification into a transaction this phone still holds unpaired.
 * Take the pairing (shop name, slots, fee split); the phone's own category / note edits stay.
 */
function takeCloudPairing(local: Transaction, cloud: Transaction, cloudTxs: Transaction[]): Partial<Transaction> {
  if (local.id.startsWith('sub:')) {
    return {
      frontendSlot: local.frontendSlot ?? cloud.frontendSlot,
      bankSlot: local.bankSlot ?? cloud.bankSlot,
    };
  }
  // Splitting a pair on the phone locks it, so an unlocked local copy never undoes a split.
  if (local.isLocked || !cloud.isLocked) return {};
  const gap = local.amount - cloud.amount;
  const feeBooked =
    gap > 0 &&
    cloudTxs.some((t) => !t.deletedAt && t.idempotencyKey === transferFeeKey(cloud.id) && t.amount === gap);
  return {
    method: cloud.method,
    frontendSlot: cloud.frontendSlot,
    bankSlot: cloud.bankSlot,
    mergedMetadata: cloud.mergedMetadata,
    occurredAt: cloud.occurredAt,
    timeSource: cloud.timeSource,
    idempotencyKey: cloud.idempotencyKey,
    payeeId: local.payeeId ?? cloud.payeeId,
    merchant: local.merchant ?? cloud.merchant,
    category: local.category ?? cloud.category,
    ...(feeBooked ? { amount: cloud.amount } : {}),
  };
}

/**
 * Intelligently merge local App LedgerData with Cloud D1 LedgerData so that
 * Shortcut ingests on the Cloud automatically appear in the App without losing
 * local manual edits, settings, or debt records.
 *
 * `adoptCloud`: this phone has never synced with this cloud ledger (fresh install), so its
 * empty settings / lists mean "not loaded yet", not "deleted".
 */
export function mergeLedgerData(localRaw: LedgerData, cloudRaw: LedgerData, opts: { adoptCloud?: boolean } = {}): {
  merged: LedgerData;
  newlySyncedTxs: Transaction[];
} {
  const local = sanitizeLedgerData(localRaw);
  const cloud = sanitizeLedgerData(cloudRaw);

  const txById = new Map<string, Transaction>();
  const txByIdemKey = new Set<string>();
  for (const t of local.transactions) {
    txById.set(t.id, t);
    if (!t.deletedAt && t.idempotencyKey) txByIdemKey.add(t.idempotencyKey);
  }

  const newlySyncedTxs: Transaction[] = [];
  for (const ct of cloud.transactions) {
    const existing = txById.get(ct.id);
    if (existing) {
      // Local (`existing`) is authoritative for user edits (category, isAdvance, deletedAt, amount, note)
      txById.set(ct.id, {
        ...ct,
        ...existing,
        // Local decides deletion both ways, so restoring from the trash reaches the cloud too.
        deletedAt: existing.deletedAt,
        isLocked: existing.isLocked || ct.isLocked,
        isAdvance: existing.isAdvance,
        mergedMetadata: existing.mergedMetadata ?? ct.mergedMetadata,
        ...takeCloudPairing(existing, ct, cloud.transactions),
      });
    } else if (ct.idempotencyKey && txByIdemKey.has(ct.idempotencyKey)) {
      continue;
    } else {
      txById.set(ct.id, ct);
      if (ct.idempotencyKey) txByIdemKey.add(ct.idempotencyKey);
      if (!ct.deletedAt) newlySyncedTxs.push(ct);
    }
  }

  const eventById = new Map<string, StoredEvent>();
  for (const ev of cloud.events) {
    eventById.set(ev.id, ev);
  }
  for (const lev of local.events) {
    const cev = eventById.get(lev.id);
    if (!cev || (lev.status === 'new_tx' && cev.status !== 'new_tx')) {
      eventById.set(lev.id, lev);
    }
  }

  const isLocalFreshEmpty =
    hasNoRecords(local) &&
    local.settings.openingBank === 0 &&
    local.settings.openingCash === 0;
  const adopt = Boolean(opts.adoptCloud) && !isLocalFreshEmpty && !hasNoRecords(cloud);

  // Subscriptions & Payees are exclusively created/deleted in the App (`local`).
  // Only inherit from `cloud` when restoring into a brand-new empty local ledger;
  // otherwise keep `local` list authoritative so deleted items never resurrect!
  const cloudSubMap = new Map<string, Subscription>(
    (cloud.subscriptions ?? []).map((s) => [s.id, s]),
  );
  const mergedSubscriptions: Subscription[] = isLocalFreshEmpty
    ? [...(cloud.subscriptions ?? [])]
    : adopt
    ? unionById(cloud.subscriptions ?? [], local.subscriptions ?? [])
    : (local.subscriptions ?? []).map((ls) => {
        const cs = cloudSubMap.get(ls.id);
        if (!cs) return ls;
        const lastChargedMonth =
          ls.lastChargedMonth && cs.lastChargedMonth
            ? ls.lastChargedMonth >= cs.lastChargedMonth
              ? ls.lastChargedMonth
              : cs.lastChargedMonth
            : ls.lastChargedMonth ?? cs.lastChargedMonth;
        return { ...ls, lastChargedMonth };
      });

  const mergedPayees: Payee[] = isLocalFreshEmpty
    ? [...(cloud.payees ?? [])]
    : adopt
    ? unionById(cloud.payees ?? [], local.payees ?? [])
    : [...(local.payees ?? [])];

  const cloudDebtMap = new Map<string, DebtRecord>(
    (cloud.debts ?? []).map((d) => [d.id, d]),
  );
  const mergedDebts: DebtRecord[] = isLocalFreshEmpty
    ? [...(cloud.debts ?? [])]
    : adopt
    ? unionById(cloud.debts ?? [], local.debts ?? [])
    : (local.debts ?? []).map((ld) => {
        const cd = cloudDebtMap.get(ld.id);
        if (!cd) return ld;
        // If Cloud auto-settled this debt via a transfer screenshot, keep the state with more settlements
        if ((cd.settlements?.length ?? 0) > (ld.settlements?.length ?? 0)) {
          return cd;
        }
        return ld;
      });

  const ls = local.settings;
  const cs = cloud.settings;
  // Settings are exclusively configured in the App (`local`).
  // Only inherit `cloud.settings` when restoring into a brand-new empty local ledger;
  // otherwise keep `local.settings` 100% authoritative (including when a user sets any value to 0!).
  const mergedSettings: Settings = isLocalFreshEmpty
    ? {
        ...ls,
        ...cs,
        ownAccountSuffix: cs.ownAccountSuffix || ls.ownAccountSuffix || '83151',
      }
    : adopt
    ? adoptSettings(cs, ls)
    : {
        ...cs,
        ...ls,
        ownAccountSuffix: ls.ownAccountSuffix || cs.ownAccountSuffix || '83151',
      };

  const merged: LedgerData = sanitizeLedgerData({
    settings: mergedSettings,
    transactions: Array.from(txById.values()),
    events: Array.from(eventById.values()).slice(-120),
    payees: mergedPayees,
    subscriptions: mergedSubscriptions,
    debts: mergedDebts,
  });

  return { merged, newlySyncedTxs };
}

/**
 * Pure in-memory implementation of the ledger, mirroring the Worker. Used by
 * the App when no cloud URL is configured, and by the test-suite.
 */
export class MemoryLedger {
  constructor(public data: LedgerData = emptyLedger()) {
    this.data = sanitizeLedgerData(this.data);
  }

  get debts(): DebtRecord[] {
    if (!Array.isArray(this.data.debts)) {
      this.data.debts = [];
    }
    return this.data.debts;
  }

  summary(now: string): DashboardSummary {
    return buildSummary(this.data.settings, this.data.transactions, this.data.subscriptions, now);
  }

  ingest(sourceHint: EventSource | null, rawInput: RawInput, now: string): IngestResult {
    const raw = normalizeRawInput(rawInput);
    const source =
      sourceHint ??
      guessSource(raw.text ?? '') ??
      (raw.amount || raw.merchant ? 'wallet' : 'efingo');
    const parsed = resolveAccountChange(
      parseEvent(source, raw, now, this.data.settings.ownAccountSuffix),
      this.data.transactions,
    );
    const fingerprint = fingerprintOf(raw);
    const eventId = uuid();
    const at = Date.parse(parsed.occurredAt);
    const windowMs = (PAIR_WINDOW_MIN + 1) * 60000;
    const candidates = this.data.transactions.filter(
      (t) => !t.deletedAt && Math.abs(Date.parse(t.occurredAt) - at) <= windowMs,
    );
    const recentEvents: RecentEvent[] = this.data.events
      .filter((e) => Math.abs(Date.parse(e.receivedAt) - Date.parse(now)) <= 60000)
      .filter((e) => e.status !== 'discarded_otp' && e.status !== 'ignored' && e.status !== 'parse_failed')
      .map((e) => ({ id: e.id, source: e.source, fingerprint: e.fingerprint, receivedAt: e.receivedAt, transactionId: e.transactionId }));
    const key = idempotencyKeyFor(parsed);
    const keyMatch = key
      ? this.data.transactions.find(
          (t) => !t.deletedAt && (t.idempotencyKey === key || t.idempotencyKey?.startsWith(`${key}#`)),
        ) ?? null
      : null;

    let decision = decideIngest({
      event: { id: eventId, parsed, fingerprint, receivedAt: now },
      recentEvents,
      candidates,
      keyMatch,
      payees: this.data.payees,
      history: this.data.transactions,
      newTransactionId: uuid(),
      now,
    });

    // The bank / Wallet notification of a subscription that was already posted automatically.
    if (decision.action === 'create' && parsed.kind === 'card_spend') {
      const slot = parsed.source === 'wallet' ? 'frontendSlot' : 'bankSlot';
      const posted = this.data.transactions.find(
        (t) =>
          t.id.startsWith('sub:') &&
          !t.deletedAt &&
          t[slot] === null &&
          t.amount === parsed.amount &&
          Math.abs(diffDays(taipeiDate(t.occurredAt), taipeiDate(parsed.occurredAt))) <= 3,
      );
      if (posted) {
        decision = {
          action: 'merge',
          reason: `固定扣款「${posted.merchant ?? ''}」已自動入帳，合併為同一筆`,
          transactionId: posted.id,
          patch: slot === 'frontendSlot' ? { frontendSlot: 'apple_pay' } : { bankSlot: 'efingo_push' },
        };
      }
    }

    let tx: Transaction | null = null;
    let debtAutoSettledNote = '';
    if (decision.action === 'create') {
      tx = decision.transaction;
      if (tx.idempotencyKey) {
        tx.idempotencyKey = `${tx.idempotencyKey}#${eventId.slice(0, 6)}`;
      }
      if (parsed.kind === 'card_spend') {
        const m = matchSubscription(this.data.subscriptions, tx.amount, tx.occurredAt);
        if (m) {
          tx.merchant = tx.merchant ?? m.sub.name;
          tx.category = '訂閱';
          m.sub.lastChargedMonth = m.month;
        }
      } else if (parsed.kind === 'transfer_out' && parsed.payeeSuffix) {
        // Idea 6: Smart matching between transfer screenshot suffix and open 'i_owe' debts
        const matchedPayee = this.data.payees.find((p) => p.accountSuffix === parsed.payeeSuffix);
        const matchingDebts = this.debts
          .filter(
            (d) =>
              d.status === 'open' &&
              d.direction === 'i_owe' &&
              d.remainingAmount > 0 &&
              (d.accountSuffix === parsed.payeeSuffix ||
                (matchedPayee && d.personName.trim() === matchedPayee.displayName.trim())),
          )
          .sort((a, b) => Date.parse(a.occurredAt) - Date.parse(b.occurredAt));

        if (matchingDebts.length > 0) {
          let leftToOffset = tx.amount;
          let totalOffset = 0;
          const personName = matchingDebts[0].personName;
          for (const d of matchingDebts) {
            if (leftToOffset <= 0) break;
            const take = Math.min(d.remainingAmount, leftToOffset);
            if (take <= 0) continue;
            d.remainingAmount -= take;
            leftToOffset -= take;
            totalOffset += take;
            d.settlements.push({
              id: uuid(),
              amount: take,
              accountId: 'bank',
              linkedTxId: tx.id,
              note: `⚡ 轉帳截圖 (****${parsed.payeeSuffix}) 自動沖銷`,
              settledAt: now,
            });
            if (d.remainingAmount <= 0) {
              d.remainingAmount = 0;
              d.status = 'settled';
              d.settledAt = now;
            }
          }
          if (totalOffset > 0) {
            tx.isAdvance = true; // Repayment does not eat into personal monthly spending budget
            tx.category = '欠款歸還';
            tx.merchant = `歸還 ${personName}`;
            tx.note = `⚡ 轉帳截圖自動沖銷欠款 $${totalOffset}`;
            debtAutoSettledNote = `（🤝 已自動沖銷對「${personName}」欠款 $${totalOffset}，不扣個人預算）`;
          }
        }
      }
      this.data.transactions.push(tx);
    } else if (decision.action === 'merge') {
      const idx = this.data.transactions.findIndex((t) => t.id === decision.transactionId);
      tx = { ...this.data.transactions[idx], ...decision.patch };
      this.data.transactions[idx] = tx;
    } else if (decision.action === 'duplicate' && decision.transactionId) {
      tx = this.data.transactions.find((t) => t.id === decision.transactionId) ?? null;
    }

    // 轉帳手續費: book the fee shown on the transfer screen as its own expense (once per transfer).
    // A bank notification's amount includes the fee; when it pairs with a screenshot the gap is the fee.
    let feeNote = '';
    const feeAmount =
      (parsed.fee && parsed.fee > 0 ? parsed.fee : 0) ||
      (decision.action === 'merge' && decision.fee && decision.fee > 0 ? decision.fee : 0);
    if (
      tx &&
      (decision.action === 'create' || decision.action === 'merge') &&
      parsed.kind === 'transfer_out' &&
      feeAmount > 0
    ) {
      const feeKey = transferFeeKey(tx.id);
      const hasFee = this.data.transactions.some((t) => !t.deletedAt && t.idempotencyKey === feeKey);
      if (!hasFee) {
        this.data.transactions.push(createTransferFee(uuid(), tx, feeAmount, now));
        feeNote = `（含手續費 $${feeAmount}）`;
      }
    }

    const status = statusOf(decision, parsed);
    const rawPreviewSource = (raw.text && raw.text.trim()) ? raw.text : fingerprint;
    const maskedRaw =
      parsed.kind === 'otp' ? null : maskSensitiveText(rawPreviewSource.slice(0, 2000));
    this.data.events.push({
      id: eventId,
      source: parsed.source,
      rawText: maskedRaw,
      fingerprint: parsed.kind === 'otp' ? '' : maskSensitiveText(fingerprint),
      receivedAt: now,
      parsed,
      transactionId: tx?.id ?? null,
      status,
      reason: decision.reason,
    });
    // Prune events older than 30 days and cap at 300 entries
    const cutoffMs = Date.parse(now) - 30 * 24 * 60 * 60 * 1000;
    if (Number.isFinite(cutoffMs)) {
      this.data.events = this.data.events.filter((e) => {
        const ms = Date.parse(e.receivedAt);
        return !Number.isFinite(ms) || ms >= cutoffMs;
      });
    }
    if (this.data.events.length > 300) this.data.events.splice(0, this.data.events.length - 300);

    const summary = this.summary(now);
    const baseMsg = `${messageFor(decision, tx, summary)}${feeNote}`;
    return {
      status,
      reason: decision.reason,
      transaction: tx,
      message: debtAutoSettledNote ? `${baseMsg} ${debtAutoSettledNote}` : baseMsg,
      summary,
    };
  }

  upsert(tx: Transaction): void {
    const idx = this.data.transactions.findIndex((t) => t.id === tx.id);
    if (idx >= 0) this.data.transactions[idx] = tx;
    else this.data.transactions.push(tx);
  }

  /** Record an ATM transaction, replacing the transfer its bank notification may have booked already. */
  addAtm(created: Transaction[], now: string): void {
    const notified = findAtmNotification(created[0], this.data.transactions);
    if (notified) this.remove(notified.id, now);
    created.forEach((t) => this.upsert(t));
  }

  update(id: string, patch: Partial<Transaction>): Transaction | null {
    const idx = this.data.transactions.findIndex((t) => t.id === id);
    if (idx < 0) return null;
    this.data.transactions[idx] = { ...this.data.transactions[idx], ...patch, id };
    return this.data.transactions[idx];
  }

  remove(id: string, now: string) {
    const removed = this.update(id, { deletedAt: now });
    if (removed) this.setRepaymentVoided(id, now);
    return removed;
  }

  restore(id: string) {
    const restored = this.update(id, { deletedAt: null });
    if (restored) this.setRepaymentVoided(id, null);
    return restored;
  }

  /**
   * Deleting a repayment reopens the debt it paid; restoring it pays the debt again.
   * The settlement stays in the list (flagged), because a sync keeps the copy with more settlements.
   */
  private setRepaymentVoided(txId: string, voidedAt: string | null): void {
    this.data.debts = this.debts.map((d) => {
      let remaining = d.remainingAmount;
      let changed = false;
      const settlements = d.settlements.map((s) => {
        if (s.linkedTxId !== txId || Boolean(s.voidedAt) === Boolean(voidedAt)) return s;
        // Paid some other way in the meantime: leave this repayment out.
        if (!voidedAt && remaining < s.amount) return s;
        remaining += voidedAt ? s.amount : -s.amount;
        changed = true;
        return { ...s, voidedAt };
      });
      if (!changed) return d;
      const settled = remaining <= 0;
      return {
        ...d,
        settlements,
        remainingAmount: Math.max(0, remaining),
        status: settled ? ('settled' as const) : ('open' as const),
        settledAt: settled ? d.settledAt ?? new Date().toISOString() : null,
      };
    });
  }

  /** Permanently drop what has been in the trash for more than `days` days. */
  purgeExpiredTrash(now: string, days = 7): number {
    const cutoff = Date.parse(now) - days * 24 * 60 * 60 * 1000;
    const expired = this.data.transactions.filter((t) => t.deletedAt && Date.parse(t.deletedAt) < cutoff);
    for (const t of expired) this.hardDelete(t.id);
    return expired.length;
  }

  hardDelete(id: string): Transaction | null {
    const target = this.data.transactions.find((t) => t.id === id) ?? null;
    if (!target) return null;
    this.data.transactions = this.data.transactions.filter((t) => t.id !== id);
    this.data.events = this.data.events.filter((e) => e.transactionId !== id);
    return target;
  }

  emptyTrash(): number {
    const trashedIds = new Set(
      this.data.transactions.filter((t) => Boolean(t.deletedAt)).map((t) => t.id),
    );
    if (trashedIds.size === 0) return 0;
    this.data.transactions = this.data.transactions.filter((t) => !t.deletedAt);
    this.data.events = this.data.events.filter(
      (e) => !e.transactionId || !trashedIds.has(e.transactionId),
    );
    return trashedIds.size;
  }

  split(id: string, now: string): boolean {
    const tx = this.data.transactions.find((t) => t.id === id);
    if (!tx) return false;
    const res = splitTransaction(tx, uuid(), now);
    if (!res) return false;
    this.upsert(res.updated);
    this.upsert(res.created);
    return true;
  }

  reconcile(accountId: AccountId, actual: number, affectsBudget: boolean, now: string): Transaction | null {
    const bal = computeBalances(this.data.settings, this.data.transactions)[accountId];
    const adj = createAdjustment(uuid(), accountId, bal, actual, affectsBudget, now);
    if (adj) this.data.transactions.push(adj);
    return adj;
  }

  /** Post subscriptions that are due. Returns the created transactions. */
  chargeSubscriptions(now: string): Transaction[] {
    const out: Transaction[] = [];
    for (const { sub, month, due } of dueSubscriptions(this.data.subscriptions, now)) {
      const tx: Transaction = {
        id: `sub:${sub.id}:${month}`,
        amount: sub.amount,
        type: 'expense',
        method: 'other',
        category: '訂閱',
        merchant: sub.name,
        note: '固定扣款（自動）',
        accountId: sub.accountId,
        toAccountId: null,
        payeeId: null,
        frontendSlot: null,
        bankSlot: null,
        idempotencyKey: `sub:${sub.id}:${month}`,
        isLocked: true,
        mergedMetadata: null,
        timeSource: 'manual',
        affectsBudget: true,
        isAdvance: false,
        deletedAt: null,
        occurredAt: `${due}T04:00:00.000Z`, // noon Taipei
        createdAt: now,
      };
      if (!this.data.transactions.some((t) => t.id === tx.id)) {
        this.data.transactions.push(tx);
        out.push(tx);
      }
      sub.lastChargedMonth = month;
    }
    return out;
  }

  /**
   * Add a new debt record ('owed_to_me' or 'i_owe').
   * If `syncAccountId` is provided, also records the corresponding balance movement
   * without affecting the user's personal monthly spending budget.
   */
  addDebt(
    input: {
      personName: string;
      direction: DebtDirection;
      amount: number;
      title: string;
      note?: string | null;
      accountSuffix?: string | null;
      dueDate?: string | null;
      syncAccountId?: AccountId | null;
      sourceTxId?: string | null;
      occurredAt?: string;
    },
    now: string,
  ): DebtRecord {
    const cleanAmount = Math.max(1, Math.round(input.amount));
    const cleanName = input.personName.trim() || '朋友';
    const cleanTitle = input.title.trim() || (input.direction === 'owed_to_me' ? '代墊款項' : '借入款項');
    const cleanSuffix = input.accountSuffix?.trim()
      ? input.accountSuffix.trim().replace(/\D/g, '').slice(-5) || null
      : null;
    const occurredAt = input.occurredAt ?? now;

    let linkedTxId = input.sourceTxId ?? null;
    if (input.syncAccountId && !linkedTxId) {
      if (input.direction === 'owed_to_me') {
        const tx = createManualExpense({
          id: uuid(),
          amount: cleanAmount,
          method: input.syncAccountId === 'bank' ? 'bank_transfer' : 'cash',
          category: '代墊借出',
          merchant: `${cleanName}（${cleanTitle}）`,
          note: input.note?.trim() || '新增別人欠我（代墊／借出）',
          occurredAt,
          now,
        });
        tx.isAdvance = true;
        this.upsert(tx);
        linkedTxId = tx.id;
      } else {
        const tx = createIncome(
          uuid(),
          cleanAmount,
          input.syncAccountId,
          `向 ${cleanName} 借入（${cleanTitle}）`,
          now,
        );
        tx.merchant = `向 ${cleanName} 借入（${cleanTitle}）`;
        tx.category = '借入款項';
        tx.occurredAt = occurredAt;
        this.upsert(tx);
        linkedTxId = tx.id;
      }
    }

    const record: DebtRecord = {
      id: uuid(),
      personName: cleanName,
      direction: input.direction,
      originalAmount: cleanAmount,
      remainingAmount: cleanAmount,
      title: cleanTitle,
      note: input.note?.trim() || null,
      accountSuffix: cleanSuffix,
      sourceTxId: linkedTxId,
      dueDate: input.dueDate?.trim() || null,
      status: 'open',
      settlements: [],
      occurredAt,
      createdAt: now,
      settledAt: null,
    };

    this.debts.push(record);
    return record;
  }

  /**
   * Idea 5: Partial or full debt repayment with optional bank/cash balance sync.
   */
  settleDebt(
    debtId: string,
    amount: number,
    accountId: AccountId | null,
    note: string | null,
    now: string,
  ): { debt: DebtRecord; transaction: Transaction | null; paidAmount: number } | null {
    const debt = this.debts.find((d) => d.id === debtId);
    if (!debt || debt.status === 'settled' || debt.remainingAmount <= 0) return null;

    const paidAmount = Math.min(debt.remainingAmount, Math.max(1, Math.round(amount)));
    let linkedTx: Transaction | null = null;

    if (accountId) {
      if (debt.direction === 'owed_to_me') {
        linkedTx = createIncome(
          uuid(),
          paidAmount,
          accountId,
          `${debt.personName} 歸還（${debt.title}）`,
          now,
        );
        linkedTx.merchant = `${debt.personName} 歸還（${debt.title}）`;
        linkedTx.category = '欠款收回';
        this.upsert(linkedTx);
      } else {
        linkedTx = createManualExpense({
          id: uuid(),
          amount: paidAmount,
          method: accountId === 'bank' ? 'bank_transfer' : 'cash',
          category: '欠款歸還',
          merchant: `歸還 ${debt.personName}（${debt.title}）`,
          note: note?.trim() || '結清／歸還欠款',
          occurredAt: now,
          now,
        });
        linkedTx.isAdvance = true;
        this.upsert(linkedTx);
      }
    }

    const settlement: DebtSettlement = {
      id: uuid(),
      amount: paidAmount,
      accountId,
      linkedTxId: linkedTx?.id ?? null,
      note: note?.trim() || null,
      settledAt: now,
    };

    debt.settlements.push(settlement);
    debt.remainingAmount = Math.max(0, debt.remainingAmount - paidAmount);
    if (debt.remainingAmount === 0) {
      debt.status = 'settled';
      debt.settledAt = now;
    }

    return { debt, transaction: linkedTx, paidAmount };
  }

  /**
   * Idea 1: Auto-Netting for a specific person.
   * Offsets mutual open debts ('owed_to_me' vs 'i_owe') for the same person.
   */
  netPersonDebts(
    personName: string,
    now: string,
  ): { offsetAmount: number; affectedCount: number } {
    const key = personName.trim();
    const owedToMeList = this.debts
      .filter((d) => d.status === 'open' && d.direction === 'owed_to_me' && d.personName.trim() === key && d.remainingAmount > 0)
      .sort((a, b) => Date.parse(a.occurredAt) - Date.parse(b.occurredAt));
    const iOweList = this.debts
      .filter((d) => d.status === 'open' && d.direction === 'i_owe' && d.personName.trim() === key && d.remainingAmount > 0)
      .sort((a, b) => Date.parse(a.occurredAt) - Date.parse(b.occurredAt));

    const totalOwedToMe = owedToMeList.reduce((acc, d) => acc + d.remainingAmount, 0);
    const totalIOwe = iOweList.reduce((acc, d) => acc + d.remainingAmount, 0);
    const offsetAmount = Math.min(totalOwedToMe, totalIOwe);
    if (offsetAmount <= 0) {
      return { offsetAmount: 0, affectedCount: 0 };
    }

    let affectedCount = 0;
    const applyOffset = (list: DebtRecord[], targetOffset: number) => {
      let left = targetOffset;
      for (const d of list) {
        if (left <= 0) break;
        const take = Math.min(d.remainingAmount, left);
        if (take <= 0) continue;
        d.remainingAmount -= take;
        left -= take;
        d.settlements.push({
          id: uuid(),
          amount: take,
          accountId: null,
          linkedTxId: null,
          note: `⚡ 與「${key}」雙向欠款自動互抵`,
          settledAt: now,
        });
        if (d.remainingAmount <= 0) {
          d.remainingAmount = 0;
          d.status = 'settled';
          d.settledAt = now;
        }
        affectedCount += 1;
      }
    };

    applyOffset(owedToMeList, offsetAmount);
    applyOffset(iOweList, offsetAmount);
    return { offsetAmount, affectedCount };
  }

  /**
   * Idea 2: Convert or AA-split an existing expense transaction into 1 or more 'owed_to_me' debt records,
   * while protecting the user's personal monthly budget from friends' shares!
   */
  convertTxToDebtSplit(
    txId: string,
    splits: Array<{ personName: string; amount: number; accountSuffix?: string | null }>,
    now: string,
  ): DebtRecord[] {
    const tx = this.data.transactions.find((t) => t.id === txId && !t.deletedAt);
    if (!tx || tx.type !== 'expense') return [];

    const validSplits = splits
      .map((s) => ({
        personName: s.personName.trim() || '朋友',
        amount: Math.max(0, Math.round(s.amount)),
        accountSuffix: s.accountSuffix?.trim() || null,
      }))
      .filter((s) => s.amount > 0);
    if (validSplits.length === 0) return [];

    const totalAdvance = validSplits.reduce((sum, s) => sum + s.amount, 0);
    const originalTitle = tx.merchant ?? tx.category ?? '代墊消費';

    let advanceTxId = tx.id;
    if (totalAdvance >= tx.amount) {
      tx.isAdvance = true;
      tx.note = `🤝 全額代墊（${validSplits.map((s) => `${s.personName} $${s.amount}`).join('、')}）`;
    } else {
      const personalShare = tx.amount - totalAdvance;
      tx.amount = personalShare;
      tx.isAdvance = false;
      tx.note = `🧮 AA拆帳個人自付 $${personalShare}（另幫朋友代墊 $${totalAdvance}）`;

      const advTx: Transaction = {
        ...tx,
        id: uuid(),
        amount: totalAdvance,
        merchant: `${originalTitle}（代墊拆帳）`,
        note: `🤝 幫 ${validSplits.map((s) => `${s.personName} $${s.amount}`).join('、')} 代墊`,
        idempotencyKey: null,
        isLocked: true,
        mergedMetadata: null,
        isAdvance: true,
        createdAt: now,
      };
      this.data.transactions.push(advTx);
      advanceTxId = advTx.id;
    }

    const createdDebts: DebtRecord[] = [];
    for (const s of validSplits) {
      const rec = this.addDebt(
        {
          personName: s.personName,
          direction: 'owed_to_me',
          amount: s.amount,
          title: originalTitle,
          note: `由消費明細「${originalTitle}」轉入代墊`,
          accountSuffix: s.accountSuffix,
          syncAccountId: null,
          sourceTxId: advanceTxId,
          occurredAt: tx.occurredAt,
        },
        now,
      );
      createdDebts.push(rec);
    }
    return createdDebts;
  }

  deleteDebt(debtId: string): boolean {
    const before = this.debts.length;
    this.data.debts = this.debts.filter((d) => d.id !== debtId);
    return this.data.debts.length < before;
  }
}
