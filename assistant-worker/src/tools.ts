/**
 * 唯讀查詢工具。全部是純函式：輸入是帳本資料，輸出是 JSON，不寫任何東西。
 * 算法直接用 App 的 core/（buildSummary、computeSafeToSpend、scold…），數字才會和 App 一致。
 */
import {
  addDays,
  buildSummary,
  clampedDate,
  isMicroSpend,
  MemoryLedger,
  scold,
  spendingOf,
  taipeiDate,
  taipeiMonth,
} from '../../core';
import type { LedgerData, ScoldMode, Subscription, Transaction } from '../../core';

export interface Snapshot {
  data: LedgerData;
  /** D1 ledger_snapshot.updated_at（雲端那份最後寫入時間）。 */
  updatedAt: string | null;
}

const round = (n: number) => Math.round(n * 100) / 100;

/** 在記憶體裡整理帳本（和 App 同一個 sanitize），不寫回 D1。 */
export function openSnapshot(json: string | null, updatedAt: string | null): Snapshot {
  if (!json) throw new Error('雲端還沒有帳本資料');
  const ledger = new MemoryLedger(JSON.parse(json) as LedgerData);
  return { data: ledger.data, updatedAt };
}

function freshness(snap: Snapshot, now: string) {
  return {
    cloudUpdatedAt: snap.updatedAt,
    queriedAt: now,
    note: 'App 裡手動改的帳要等上傳完成才會出現在這裡；捷徑記的帳是直接進雲端的。',
  };
}

function liveTxs(txs: Transaction[]): Transaction[] {
  return txs.filter((t) => !t.deletedAt);
}

/** 未來 days 天內（含今天）每個啟用中固定扣款的下一次扣款日。 */
export function upcomingCharges(subs: Subscription[], now: string, days: number) {
  const today = taipeiDate(now);
  const limit = addDays(today, days);
  const out: Array<{ name: string; amount: number; due: string; accountId: string; daysAway: number }> = [];
  for (const s of subs) {
    if (!s.isActive) continue;
    const months = new Set<string>();
    let cur = today;
    while (cur <= limit) {
      months.add(cur.slice(0, 7));
      cur = addDays(cur, 28);
    }
    months.add(limit.slice(0, 7));
    for (const ym of [...months].sort()) {
      const [y, m] = ym.split('-').map(Number);
      const due = clampedDate(y, m, s.billingDay);
      const charged = s.lastChargedMonth !== null && s.lastChargedMonth >= ym;
      if (due >= today && due <= limit && !charged) {
        out.push({
          name: s.name,
          amount: s.amount,
          due,
          accountId: s.accountId,
          daysAway: Math.round((Date.parse(due) - Date.parse(today)) / 86_400_000),
        });
      }
    }
  }
  return out.sort((a, b) => a.due.localeCompare(b.due));
}

export interface Alert {
  type: 'subscription_soon' | 'subscription_today' | 'budget_90' | 'over_today';
  message: string;
}

/** 給 Muse 每天早上判斷要不要提醒：扣款前 2 天與當天、這期預算用到 90%、今天已超支。 */
export function computeAlerts(
  charges: Array<{ name: string; amount: number; due: string; daysAway: number }>,
  budgetUsedPct: number | null,
  todayLeft: number,
): Alert[] {
  const out: Alert[] = [];
  for (const c of charges) {
    if (c.daysAway === 0) out.push({ type: 'subscription_today', message: `今天扣款：${c.name} $${c.amount}` });
    else if (c.daysAway === 2) out.push({ type: 'subscription_soon', message: `2 天後（${c.due}）扣款：${c.name} $${c.amount}` });
  }
  if (budgetUsedPct !== null && budgetUsedPct >= 90) out.push({ type: 'budget_90', message: `這期預算已用 ${budgetUsedPct}%` });
  if (todayLeft < 0) out.push({ type: 'over_today', message: `今天已超支 $${Math.abs(todayLeft)}` });
  return out;
}

export function toolSummary(snap: Snapshot, now: string) {
  const { settings, transactions, subscriptions } = snap.data;
  const sum = buildSummary(settings, transactions, subscriptions, now);
  const s = sum.safe;
  const budgetUsedPct =
    settings.monthlyBudget > 0 ? Math.round((s.spentThisCycle / settings.monthlyBudget) * 1000) / 10 : null;
  const charges = upcomingCharges(subscriptions, now, 62);
  return {
    alerts: computeAlerts(charges, budgetUsedPct, Math.floor(s.todayLeft)),
    balances: { ...sum.balances, total: round(sum.balances.bank + sum.balances.cash) },
    todayLeft: Math.floor(s.todayLeft),
    dailyAllowance: s.dailyAllowance,
    spentToday: s.spentToday,
    cycle: { start: s.cycleStart, end: s.cycleEnd, daysRemaining: s.daysRemaining },
    spentThisCycle: s.spentThisCycle,
    monthlyBudget: settings.monthlyBudget,
    budgetUsedPercent: budgetUsedPct,
    remainingBudget: s.remainingMonthlyBudget,
    pendingSubscriptions: s.pendingSubscriptions,
    trueAvailable: s.trueAvailable,
    safetyFloor: settings.safetyFloor,
    belowSafetyFloor: s.belowSafetyFloor,
    weather: s.weather,
    batteryPercent: s.batteryPercent,
    microSpend: sum.radar,
    upcomingCharges: charges,
    lastReconciledAt: sum.lastReconciledAt,
    dataFreshness: freshness(snap, now),
  };
}

export interface TxQuery {
  from?: string;
  to?: string;
  category?: string;
  account?: 'bank' | 'cash';
  type?: Transaction['type'];
  limit?: number;
}

export function toolTransactions(snap: Snapshot, q: TxQuery, now: string) {
  const limit = Math.min(Math.max(Math.trunc(q.limit ?? 50), 1), 200);
  const rows = liveTxs(snap.data.transactions)
    .filter((t) => {
      const d = taipeiDate(t.occurredAt);
      if (q.from && d < q.from) return false;
      if (q.to && d > q.to) return false;
      if (q.category && t.category !== q.category) return false;
      if (q.account && t.accountId !== q.account && t.toAccountId !== q.account) return false;
      if (q.type && t.type !== q.type) return false;
      return true;
    })
    .sort((a, b) => b.occurredAt.localeCompare(a.occurredAt));
  return {
    total: rows.length,
    returned: Math.min(rows.length, limit),
    transactions: rows.slice(0, limit).map((t) => ({
      id: t.id,
      date: taipeiDate(t.occurredAt),
      occurredAt: t.occurredAt,
      type: t.type,
      amount: t.amount,
      account: t.accountId,
      toAccount: t.toAccountId,
      category: t.category,
      merchant: t.merchant,
      note: t.note,
      method: t.method,
    })),
    dataFreshness: freshness(snap, now),
  };
}

function prevMonth(ym: string): string {
  const [y, m] = ym.split('-').map(Number);
  return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`;
}

function byCategory(txs: Transaction[], ym: string) {
  const map = new Map<string, { total: number; count: number }>();
  let total = 0;
  for (const t of txs) {
    if (taipeiMonth(t.occurredAt) !== ym) continue;
    const s = spendingOf(t);
    if (s <= 0) continue;
    const key = t.category ?? '未分類';
    const cur = map.get(key) ?? { total: 0, count: 0 };
    cur.total += s;
    cur.count += 1;
    map.set(key, cur);
    total += s;
  }
  return { map, total: round(total) };
}

export function toolMonthReport(snap: Snapshot, month: string | undefined, now: string) {
  const ym = month && /^\d{4}-\d{2}$/.test(month) ? month : taipeiMonth(now);
  const prev = prevMonth(ym);
  const txs = liveTxs(snap.data.transactions);
  const cur = byCategory(txs, ym);
  const old = byCategory(txs, prev);
  const daily = toolSummary(snap, now).dailyAllowance;

  const categories = [...cur.map.entries()]
    .map(([category, v]) => {
      const before = old.map.get(category)?.total ?? 0;
      return {
        category,
        total: round(v.total),
        count: v.count,
        sharePercent: cur.total > 0 ? Math.round((v.total / cur.total) * 1000) / 10 : 0,
        prevMonthTotal: round(before),
        changePercent: before > 0 ? Math.round(((v.total - before) / before) * 1000) / 10 : null,
      };
    })
    .sort((a, b) => b.total - a.total);

  const monthTxs = txs.filter((t) => taipeiMonth(t.occurredAt) === ym && spendingOf(t) > 0);
  const top = [...monthTxs]
    .sort((a, b) => spendingOf(b) - spendingOf(a))
    .slice(0, 5)
    .map((t) => ({ date: taipeiDate(t.occurredAt), amount: spendingOf(t), merchant: t.merchant, category: t.category }));

  const anomalies: string[] = [];
  if (daily > 0) {
    for (const t of monthTxs) {
      if (spendingOf(t) > daily * 3) {
        anomalies.push(
          `${taipeiDate(t.occurredAt)} ${t.merchant ?? t.category ?? '支出'} $${spendingOf(t)}，超過每日額度 $${daily} 的 3 倍`,
        );
      }
    }
  }
  for (const c of categories) {
    if (c.changePercent !== null && c.changePercent >= 50) {
      anomalies.push(`「${c.category}」$${c.total}，比上月 $${c.prevMonthTotal} 多 ${c.changePercent}%`);
    }
  }

  return {
    month: ym,
    note: '以日曆月份計算（不是預算週期）。',
    totalSpent: cur.total,
    prevMonth: prev,
    prevMonthTotal: old.total,
    changePercent: old.total > 0 ? Math.round(((cur.total - old.total) / old.total) * 1000) / 10 : null,
    categories,
    topTransactions: top,
    smallSpend: {
      count: txs.filter((t) => taipeiMonth(t.occurredAt) === ym && isMicroSpend(t)).length,
      note: '單筆 200 元以內的消費（轉帳不算）',
    },
    anomalies,
    dataFreshness: freshness(snap, now),
  };
}

export interface ScoldArgs {
  item: string;
  price: number;
  mode?: ScoldMode;
  /** 時薪，由 Muse 從打工薪水帳讀取後傳入；沒傳就用 ImbrokeAF 設定的時薪。 */
  hourlyWage?: number;
}

export function toolScold(snap: Snapshot, a: ScoldArgs, now: string) {
  if (!(a.price > 0) || !Number.isFinite(a.price)) throw new Error('price 必須是大於 0 的數字');
  const wageGiven = typeof a.hourlyWage === 'number' && a.hourlyWage > 0 && Number.isFinite(a.hourlyWage);
  const settings = wageGiven ? { ...snap.data.settings, hourlyWage: a.hourlyWage as number } : snap.data.settings;
  const r = scold(a.item ?? '', a.price, a.mode ?? 'friend', settings, snap.data.transactions, snap.data.subscriptions, now);
  const hours = Math.round((a.price / (settings.hourlyWage > 0 ? settings.hourlyWage : 200)) * 10) / 10;
  return {
    verdict: r.verdict,
    verdictText: { stop: '停', think: '想想', ok: '可以' }[r.verdict],
    headline: r.headline,
    lines: r.lines,
    workHours: hours,
    hourlyWageUsed: settings.hourlyWage,
    hourlyWageSource: wageGiven ? '呼叫端傳入' : 'ImbrokeAF 設定',
    afterTodayLeft: r.afterTodayLeft,
    afterDailyAllowance: r.afterDailyAllowance,
    dataFreshness: freshness(snap, now),
  };
}
