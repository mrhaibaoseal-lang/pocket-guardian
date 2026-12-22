/** 最小的 MCP（Streamable HTTP、無狀態 JSON-RPC）實作，不需要任何套件。 */
import { proposeAll } from './inbox';
import type { InboxItem, InboxStore, ProposalInput } from './inbox';
import { parseBankNotice } from './bankNotice';
import { reconcile } from './reconcile';
import type { BankRow } from './reconcile';
import { toolMonthReport, toolScold, toolSummary, toolTransactions } from './tools';
import type { Snapshot } from './tools';

export const PROTOCOL_VERSION = '2025-03-26';

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

export const TOOLS = [
  {
    name: 'imbroke_summary',
    description:
      '查 ImbrokeAF 總覽：銀行／現金餘額、今天還能花多少、每日額度、這期已花與預算使用率、剩餘預算、是否低於安全底線、未來 2 個月的固定扣款。數字與 App 總覽一致，並附雲端資料更新時間。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: READ_ONLY,
  },
  {
    name: 'imbroke_transactions',
    description: '依日期區間（YYYY-MM-DD，台北時間）、分類、帳戶、種類查詢逐筆紀錄，新到舊，不含已刪除。預設 50 筆，最多 200。',
    inputSchema: {
      type: 'object',
      properties: {
        from: { type: 'string', description: '起日 YYYY-MM-DD（含）' },
        to: { type: 'string', description: '迄日 YYYY-MM-DD（含）' },
        category: { type: 'string' },
        account: { type: 'string', enum: ['bank', 'cash'] },
        type: { type: 'string', enum: ['expense', 'income', 'transfer', 'adjustment'] },
        limit: { type: 'integer', minimum: 1, maximum: 200 },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: 'imbroke_month_report',
    description:
      '月報：某個日曆月份的分類加總、最大 5 筆、與上個月比較、小額消費次數、異常（單筆超過每日額度 3 倍、某分類比上月多 50% 以上）。',
    inputSchema: {
      type: 'object',
      properties: { month: { type: 'string', description: 'YYYY-MM，預設本月' } },
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: 'imbroke_scold',
    description:
      '「罵醒我」試算（不會記帳）：輸入想買的品項和價格，回傳要打工幾小時、相當幾個便當、買了之後今天與之後每天還剩多少，以及判定（停／想想／可以）。hourly_wage 請先從打工薪水帳讀取再傳入；沒傳就用 ImbrokeAF 設定的時薪。',
    inputSchema: {
      type: 'object',
      properties: {
        item: { type: 'string' },
        price: { type: 'number', exclusiveMinimum: 0 },
        mode: { type: 'string', enum: ['friend', 'data', 'mom'], description: '語氣，預設 friend' },
        hourly_wage: { type: 'number', exclusiveMinimum: 0, description: '時薪（元）' },
      },
      required: ['item', 'price'],
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: 'imbroke_reconcile',
    description:
      '對帳（唯讀）：把銀行明細（你從對帳單／每日帳務通知解析出來的逐筆資料）和帳本的銀行帳戶比對，回傳「銀行有、帳本沒有」（可能漏記）和「帳本有、銀行沒有」。已處理刷卡入帳延遲、他行轉帳金額含手續費。amountDiffs 是帳本已有、但銀行實扣不同的刷卡（海外刷卡、退刷、捷運）：只補差額 diff（正數送 expense、負數送 income），不要整筆重記。結果只列給使用者看；確定是漏記或差額的才用 imbroke_propose（source=reconcile）送出，App 會自動入帳。',
    inputSchema: {
      type: 'object',
      properties: {
        bank_rows: {
          type: 'array',
          maxItems: 400,
          items: {
            type: 'object',
            properties: {
              date: { type: 'string', description: '入帳日 YYYY-MM-DD' },
              direction: { type: 'string', enum: ['轉出', '轉入'] },
              amount: { type: 'number', exclusiveMinimum: 0 },
              summary: { type: 'string', description: '摘要／對方' },
            },
            required: ['date', 'direction', 'amount'],
            additionalProperties: false,
          },
        },
        notice_text: {
          type: 'string',
          description:
            '玉山「網路銀行每日帳務訊息通知」信件內文（可把多封串在一起，每封只給一次）。會自動解析成逐筆明細；也可以和 bank_rows 一起給。你負責讀信（Gmail），本工具不碰信箱也不保存內文。',
        },
        from: { type: 'string', description: '比對起日，預設明細最早一天' },
        to: { type: 'string', description: '比對迄日，預設明細最晚一天' },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: 'imbroke_propose',
    description:
      '送出一筆或多筆帳到使用者的 App 收件匣。口頭記帳要使用者在 App 按確認才入帳，確認前可改；source=reconcile 且 account=bank 的，App 打開時會自動入帳（前後一天已有同金額的才要確認）。口頭記帳：帳戶、時間、分類由你從使用者的話判斷，沒提到才用預設（cash、現在）。對帳補記：只有銀行明細上查得到、而且確定漏記或有差額的才用 source=reconcile；不確定的用 verbal，讓使用者確認。10 分鐘內相同內容會被忽略。',
    inputSchema: {
      type: 'object',
      properties: {
        items: {
          type: 'array',
          minItems: 1,
          maxItems: 20,
          items: {
            type: 'object',
            properties: {
              kind: { type: 'string', enum: ['expense', 'income'] },
              account: { type: 'string', enum: ['cash', 'bank'], description: '預設 cash' },
              amount: { type: 'number', exclusiveMinimum: 0 },
              item: { type: 'string', description: '品項／對象' },
              category: { type: 'string' },
              occurred_at: { type: 'string', description: 'ISO 8601；沒帶時區視為台北時間；預設現在' },
              source: { type: 'string', enum: ['verbal', 'reconcile'], description: '預設 verbal' },
              note: { type: 'string' },
            },
            required: ['kind', 'amount', 'item'],
            additionalProperties: false,
          },
        },
      },
      required: ['items'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'imbroke_inbox_status',
    description: '查看收件匣：不給 id 就列出待確認與最近處理過的；給 id 查單筆（pending 待確認／confirmed 已入帳／rejected 已拒絕／cancelled 已取消）。',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, additionalProperties: false },
    annotations: READ_ONLY,
  },
  {
    name: 'imbroke_cancel',
    description: '取消一筆還沒確認的待確認帳（已確認或已拒絕的不能取消）。這不會動到帳本。',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
];

export interface Deps {
  loadSnapshot: () => Promise<Snapshot>;
  inbox: InboxStore;
  /** 送進新的待確認之後呼叫（Bark 推播）；失敗不影響送出。 */
  afterQueued?: (items: InboxItem[]) => Promise<unknown>;
}

type Rpc ={ jsonrpc?: string; id?: string | number | null; method?: string; params?: any };

function ok(id: Rpc['id'], result: unknown) {
  return { jsonrpc: '2.0', id: id ?? null, result };
}
function err(id: Rpc['id'], code: number, message: string) {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message } };
}

/** 帳本只在需要時才讀（只做 SELECT）；唯一會寫的是 deps.inbox（ai_inbox 表）。 */
export async function handleRpc(msg: Rpc, deps: Deps, now: string) {
  if (msg.id === undefined || msg.id === null) return null; // notification
  switch (msg.method) {
    case 'initialize':
      return ok(msg.id, {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: 'imbroke-assistant', version: '2.1.0' },
        instructions:
          'ImbrokeAF 記帳助理。查詢都是唯讀；imbroke_propose 只會送到使用者的 App 收件匣：口頭的要使用者按確認才入帳，對帳確定漏記的由 App 自動入帳，你無法改帳、刪帳或調預算。回答時附上資料更新時間。',
      });
    case 'ping':
      return ok(msg.id, {});
    case 'tools/list':
      return ok(msg.id, { tools: TOOLS });
    case 'tools/call': {
      const name = msg.params?.name as string;
      const a = msg.params?.arguments ?? {};
      if (!TOOLS.some((t) => t.name === name)) return err(msg.id, -32602, `未知工具：${name}`);
      try {
        let out: unknown;
        if (name === 'imbroke_propose') {
          const items: ProposalInput[] = (Array.isArray(a.items) ? a.items : []).map((i: any) => ({ ...i, occurredAt: i.occurred_at }));
          const results = await proposeAll(deps.inbox, items, now);
          const queued: InboxItem[] = [];
          for (const r of results) if (r.result === 'queued' && r.id) { const it = await deps.inbox.get(r.id); if (it) queued.push(it); }
          let push: unknown;
          if (queued.length && deps.afterQueued) {
            try { push = await deps.afterQueued(queued); } catch (e) { push = { error: String((e as Error)?.message || e) }; }
          }
          const pushed = !!push && typeof push === 'object' && 'sent' in (push as object);
          out = {
            note: pushed
              ? '已送進 App 收件匣，也已推播到使用者的 iPhone（點通知就打開待確認）。使用者按確認後才會入帳，不用再另外推播。'
              : '已送進 App 收件匣，使用者按確認後才會入帳。',
            results,
            ...(push ? { push } : {}),
          };
        } else if (name === 'imbroke_inbox_status') {
          if (a.id) out = { item: await deps.inbox.get(String(a.id)) };
          else
            out = {
              pending: await deps.inbox.list(['pending'], 50),
              recentlyResolved: await deps.inbox.list(['confirmed', 'rejected', 'cancelled'], 20),
            };
        } else if (name === 'imbroke_cancel') {
          const id = String(a.id);
          const item = await deps.inbox.get(id);
          if (!item) throw new Error('找不到這筆');
          const done = await deps.inbox.resolvePending(id, 'cancelled', now, null);
          out = { id, cancelled: done, status: done ? 'cancelled' : item.status, note: done ? '已取消' : `目前狀態是 ${item.status}，不能取消` };
        } else if (name === 'imbroke_reconcile') {
          const snap = await deps.loadSnapshot();
          const parsed = a.notice_text ? parseBankNotice(String(a.notice_text)) : null;
          const rows: BankRow[] = [...(Array.isArray(a.bank_rows) ? a.bank_rows : []), ...(parsed?.rows ?? [])];
          if (rows.length === 0) throw new Error(`沒有可比對的銀行明細。${parsed?.warnings.join(' ') ?? '請提供 notice_text 或 bank_rows。'}`);
          out = {
            ...(parsed ? { noticeParse: { parsedRows: parsed.rows.length, expectedByEmail: parsed.expected, warnings: parsed.warnings } } : {}),
            ...reconcile(rows, snap.data.transactions, { from: a.from, to: a.to }),
            dataFreshness: { cloudUpdatedAt: snap.updatedAt, queriedAt: now },
          };
        } else {
          const snap = await deps.loadSnapshot();
          if (name === 'imbroke_summary') out = toolSummary(snap, now);
          else if (name === 'imbroke_transactions') out = toolTransactions(snap, a, now);
          else if (name === 'imbroke_month_report') out = toolMonthReport(snap, a.month, now);
          else out = toolScold(snap, { item: String(a.item ?? ''), price: Number(a.price), mode: a.mode, hourlyWage: a.hourly_wage }, now);
        }
        return ok(msg.id, { content: [{ type: 'text', text: JSON.stringify(out, null, 2) }] });
      } catch (e) {
        return ok(msg.id, { isError: true, content: [{ type: 'text', text: `查詢失敗：${(e as Error).message}` }] });
      }
    }
    default:
      return err(msg.id, -32601, `不支援的方法：${msg.method}`);
  }
}
