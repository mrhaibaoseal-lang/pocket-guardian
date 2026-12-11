/** 最小的 MCP（Streamable HTTP、無狀態 JSON-RPC）實作，不需要任何套件。 */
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
];

type Rpc = { jsonrpc?: string; id?: string | number | null; method?: string; params?: any };

function ok(id: Rpc['id'], result: unknown) {
  return { jsonrpc: '2.0', id: id ?? null, result };
}
function err(id: Rpc['id'], code: number, message: string) {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message } };
}

/** loader 只會在真的需要資料時才呼叫（只做 SELECT）。 */
export async function handleRpc(msg: Rpc, loader: () => Promise<Snapshot>, now: string) {
  if (msg.id === undefined || msg.id === null) return null; // notification
  switch (msg.method) {
    case 'initialize':
      return ok(msg.id, {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: 'imbroke-assistant', version: '1.0.0' },
        instructions: 'ImbrokeAF 記帳唯讀助理。只能查詢，不能記帳或修改。回答時請附上資料更新時間。',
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
        const snap = await loader();
        let out: unknown;
        if (name === 'imbroke_summary') out = toolSummary(snap, now);
        else if (name === 'imbroke_transactions') out = toolTransactions(snap, a, now);
        else if (name === 'imbroke_month_report') out = toolMonthReport(snap, a.month, now);
        else out = toolScold(snap, { item: String(a.item ?? ''), price: Number(a.price), mode: a.mode, hourlyWage: a.hourly_wage }, now);
        return ok(msg.id, { content: [{ type: 'text', text: JSON.stringify(out, null, 2) }] });
      } catch (e) {
        return ok(msg.id, { isError: true, content: [{ type: 'text', text: `查詢失敗：${(e as Error).message}` }] });
      }
    }
    default:
      return err(msg.id, -32601, `不支援的方法：${msg.method}`);
  }
}
