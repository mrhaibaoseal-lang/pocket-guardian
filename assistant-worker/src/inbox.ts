/**
 * 收件匣（ai_inbox）：AI 送來「待你在 App 確認」的帳。這是本 Worker 唯一會寫入的表；
 * 帳本（ledger_snapshot）永遠只讀。AI 沒有任何能改帳、刪帳、改預算的工具。
 */
export type InboxStatus = 'pending' | 'confirmed' | 'rejected' | 'cancelled';

export interface ProposalInput {
  kind: 'expense' | 'income';
  account?: 'cash' | 'bank';
  amount: number;
  item: string;
  category?: string | null;
  /** ISO 8601；沒帶時區的 YYYY-MM-DDTHH:mm 視為台北時間；沒給就用現在。 */
  occurredAt?: string;
  source?: 'verbal' | 'reconcile';
  note?: string | null;
}

export interface InboxItem {
  id: string;
  createdAt: string;
  status: InboxStatus;
  kind: 'expense' | 'income';
  account: 'cash' | 'bank';
  amount: number;
  item: string;
  category: string | null;
  occurredAt: string;
  source: 'verbal' | 'reconcile';
  note: string | null;
  resolvedAt: string | null;
  /** App 確認後在本機建立的交易 id。 */
  txId: string | null;
}

export interface InboxStore {
  list(statuses: InboxStatus[], limit: number): Promise<InboxItem[]>;
  get(id: string): Promise<InboxItem | null>;
  insert(item: InboxItem, fingerprint: string): Promise<void>;
  /** 10 分鐘內相同內容（不含已取消）的既有那筆。 */
  findRecentDuplicate(fingerprint: string, sinceIso: string): Promise<InboxItem | null>;
  /** 只在目前是 pending 時才改狀態；回傳是否有改到。 */
  resolvePending(id: string, status: InboxStatus, at: string, txId: string | null): Promise<boolean>;
  countPending(): Promise<number>;
}

export const MAX_BATCH = 20;
export const MAX_PENDING = 100;
export const MAX_AMOUNT = 1_000_000;
export const DEDUPE_WINDOW_MS = 10 * 60 * 1000;

export function newInboxId(): string {
  return `ai-${crypto.randomUUID()}`;
}

/** App 用收件匣 id 推出交易 id，所以同一筆重複確認也不會重複記帳。 */
export function txIdFor(inboxId: string): string {
  return `aitx-${inboxId}`;
}

export function normalizeTime(input: string | undefined, now: string): string {
  if (!input) return now;
  let s = input.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) s += 'T12:00';
  if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2})?$/.test(s)) s = `${s.replace(' ', 'T')}+08:00`;
  const t = Date.parse(s);
  if (!Number.isFinite(t)) throw new Error(`時間格式不正確：${input}`);
  if (t > Date.parse(now) + 24 * 3600_000) throw new Error(`時間在未來太遠：${input}`);
  if (t < Date.parse(now) - 400 * 24 * 3600_000) throw new Error(`時間太久以前：${input}`);
  return new Date(t).toISOString();
}

export function fingerprintOf(p: { kind: string; account: string; amount: number; item: string }): string {
  return `${p.kind}|${p.account}|${p.amount}|${p.item.trim().toLowerCase()}`;
}

export function validateProposal(p: ProposalInput, now: string): InboxItem {
  if (p.kind !== 'expense' && p.kind !== 'income') throw new Error('kind 必須是 expense 或 income');
  const account = p.account ?? 'cash';
  if (account !== 'cash' && account !== 'bank') throw new Error('account 必須是 cash 或 bank');
  const amount = Math.round(Number(p.amount) * 100) / 100;
  if (!Number.isFinite(amount) || amount <= 0 || amount > MAX_AMOUNT) throw new Error(`金額不合理：${p.amount}`);
  const item = String(p.item ?? '').trim().slice(0, 60);
  if (!item) throw new Error('item（品項）不能是空的');
  const source = p.source ?? 'verbal';
  if (source !== 'verbal' && source !== 'reconcile') throw new Error('source 必須是 verbal 或 reconcile');
  return {
    id: newInboxId(),
    createdAt: now,
    status: 'pending',
    kind: p.kind,
    account,
    amount,
    item,
    category: p.category ? String(p.category).trim().slice(0, 20) : null,
    occurredAt: normalizeTime(p.occurredAt, now),
    source,
    note: p.note ? String(p.note).trim().slice(0, 200) : null,
    resolvedAt: null,
    txId: null,
  };
}

export interface ProposeOutcome {
  id: string | null;
  result: 'queued' | 'duplicate_ignored' | 'rejected';
  reason?: string;
  summary: string;
}

export async function proposeAll(store: InboxStore, items: ProposalInput[], now: string): Promise<ProposeOutcome[]> {
  if (!Array.isArray(items) || items.length === 0) throw new Error('items 不能是空的');
  if (items.length > MAX_BATCH) throw new Error(`一次最多 ${MAX_BATCH} 筆`);
  let pending = await store.countPending();
  const out: ProposeOutcome[] = [];
  for (const raw of items) {
    try {
      const item = validateProposal(raw, now);
      const label = `${item.kind === 'income' ? '收入' : '支出'} ${item.account === 'bank' ? '銀行' : '現金'} $${item.amount} ${item.item}`;
      const fp = fingerprintOf(item);
      const dup = await store.findRecentDuplicate(fp, new Date(Date.parse(now) - DEDUPE_WINDOW_MS).toISOString());
      if (dup) {
        out.push({ id: dup.id, result: 'duplicate_ignored', summary: label, reason: '10 分鐘內已送過相同內容' });
        continue;
      }
      if (pending >= MAX_PENDING) {
        out.push({ id: null, result: 'rejected', summary: label, reason: `待確認已達 ${MAX_PENDING} 筆，請先到 App 處理` });
        continue;
      }
      await store.insert(item, fp);
      pending += 1;
      out.push({ id: item.id, result: 'queued', summary: label });
    } catch (e) {
      out.push({ id: null, result: 'rejected', summary: JSON.stringify(raw).slice(0, 80), reason: (e as Error).message });
    }
  }
  return out;
}

// ───────────────────────── D1 實作 ─────────────────────────

export interface D1Like {
  prepare(query: string): {
    bind(...values: unknown[]): {
      first<T = Record<string, unknown>>(): Promise<T | null>;
      all<T = Record<string, unknown>>(): Promise<{ results?: T[] }>;
      run(): Promise<{ meta?: { changes?: number } } | unknown>;
    };
  };
}

interface Row {
  id: string; created_at: string; status: InboxStatus; kind: 'expense' | 'income'; account: 'cash' | 'bank';
  amount: number; item: string; category: string | null; occurred_at: string; source: 'verbal' | 'reconcile';
  note: string | null; resolved_at: string | null; tx_id: string | null;
}

const toItem = (r: Row): InboxItem => ({
  id: r.id, createdAt: r.created_at, status: r.status, kind: r.kind, account: r.account, amount: r.amount,
  item: r.item, category: r.category, occurredAt: r.occurred_at, source: r.source, note: r.note,
  resolvedAt: r.resolved_at, txId: r.tx_id,
});

export function d1InboxStore(db: D1Like): InboxStore {
  let ready = false;
  const ensure = async () => {
    if (ready) return;
    await db
      .prepare(
        `CREATE TABLE IF NOT EXISTS ai_inbox (
          id TEXT PRIMARY KEY, created_at TEXT NOT NULL, status TEXT NOT NULL, kind TEXT NOT NULL,
          account TEXT NOT NULL, amount REAL NOT NULL, item TEXT NOT NULL, category TEXT,
          occurred_at TEXT NOT NULL, source TEXT NOT NULL, note TEXT, fingerprint TEXT NOT NULL,
          resolved_at TEXT, tx_id TEXT
        )`,
      )
      .bind()
      .run();
    ready = true;
  };
  return {
    async list(statuses, limit) {
      await ensure();
      const marks = statuses.map(() => '?').join(',');
      const r = await db
        .prepare(`SELECT * FROM ai_inbox WHERE status IN (${marks}) ORDER BY created_at DESC LIMIT ?`)
        .bind(...statuses, limit)
        .all<Row>();
      return (r.results ?? []).map(toItem);
    },
    async get(id) {
      await ensure();
      const r = await db.prepare(`SELECT * FROM ai_inbox WHERE id = ?`).bind(id).first<Row>();
      return r ? toItem(r) : null;
    },
    async insert(i, fingerprint) {
      await ensure();
      await db
        .prepare(
          `INSERT INTO ai_inbox (id, created_at, status, kind, account, amount, item, category, occurred_at, source, note, fingerprint)
           VALUES (?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(i.id, i.createdAt, i.kind, i.account, i.amount, i.item, i.category, i.occurredAt, i.source, i.note, fingerprint)
        .run();
    },
    async findRecentDuplicate(fp, since) {
      await ensure();
      const r = await db
        .prepare(`SELECT * FROM ai_inbox WHERE fingerprint = ? AND created_at >= ? AND status != 'cancelled' ORDER BY created_at DESC LIMIT 1`)
        .bind(fp, since)
        .first<Row>();
      return r ? toItem(r) : null;
    },
    async resolvePending(id, status, at, txId) {
      await ensure();
      const r = (await db
        .prepare(`UPDATE ai_inbox SET status = ?, resolved_at = ?, tx_id = ? WHERE id = ? AND status = 'pending'`)
        .bind(status, at, txId, id)
        .run()) as { meta?: { changes?: number } };
      return (r?.meta?.changes ?? 0) > 0;
    },
    async countPending() {
      await ensure();
      const r = await db.prepare(`SELECT COUNT(*) AS n FROM ai_inbox WHERE status = 'pending'`).bind().first<{ n: number }>();
      return r?.n ?? 0;
    },
  };
}
