/**
 * 解析玉山「網路銀行每日帳務訊息通知」信件內文，轉成 imbroke_reconcile 用的銀行明細。
 * 純文字解析：讀信由 Muse 或 Claude（用 Gmail 連接器）負責，本 Worker 不碰信箱、也不保存內文。
 *
 * 信件格式：「謹通知 您有 N 筆帳務通知，明細如下：」＋表格
 *   類別 | 通知訊息 | 帳號 | 日期 | 幣別/金額 | 備註
 *   帳務異動 | 帳務異動-轉出 | ****1234 | 2026/12/05 | 交易金額：NTD 1,010 | 備註
 * 「帳務異動-轉出」＝ATM 提款、繳費、轉帳、消費扣款；「帳務異動-轉入」＝存款、收款、薪資。
 * 只有日期，沒有時間。
 */
import type { BankRow } from './reconcile';

export interface NoticeParseResult {
  rows: BankRow[];
  /** 信件宣告的筆數（「您有 N 筆」加總），找不到就是 null。 */
  expected: number | null;
  warnings: string[];
}

const DATE_RE = /(20\d{2})\s*[/.-]\s*(\d{1,2})\s*[/.-]\s*(\d{1,2})/;
const AMOUNT_RE = /NTD\s*\$?\s*([\d,]+(?:\.\d+)?)/i;
const DIR_RE = /帳務異動\s*[-－﹣‐–—]\s*(轉出|轉入)/;

export function parseBankNotice(text: string): NoticeParseResult {
  const warnings: string[] = [];
  const clean = String(text ?? '').replace(/<[^>]+>/g, '\n').replace(/&nbsp;/g, ' ');
  let expected: number | null = null;
  for (const m of clean.matchAll(/您有\s*(\d+)\s*筆/g)) expected = (expected ?? 0) + Number(m[1]);

  const tokens = clean
    .split(/[|\t\r\n｜]+/)
    .map((t) => t.trim())
    .filter(Boolean);

  type Draft = { direction: '轉出' | '轉入'; date?: string; amount?: number; remark: string[] };
  const drafts: Draft[] = [];
  let cur: Draft | null = null;

  for (const tok of tokens) {
    const d = tok.match(DIR_RE);
    if (d) {
      cur = { direction: d[1] as '轉出' | '轉入', remark: [] };
      drafts.push(cur);
      continue;
    }
    if (!cur) continue;
    if (/^(帳務異動|類別|通知訊息|帳號|日期|幣別\/?金額|備註)$/.test(tok)) {
      if (tok === '帳務異動') cur = null; // 下一列的類別欄
      continue;
    }
    const a = tok.match(AMOUNT_RE);
    if (a && cur.amount === undefined) {
      cur.amount = Number(a[1].replace(/,/g, ''));
      continue;
    }
    const dt = tok.match(DATE_RE);
    if (dt && cur.date === undefined && tok.replace(DATE_RE, '').trim().length <= 2) {
      cur.date = `${dt[1]}-${dt[2].padStart(2, '0')}-${dt[3].padStart(2, '0')}`;
      continue;
    }
    if (/\*{2,}|^\d{0,4}\*+\d*$/.test(tok) && tok.length <= 24) continue; // 遮罩帳號
    cur.remark.push(tok);
  }

  const rows: BankRow[] = [];
  drafts.forEach((r, i) => {
    if (!r.date || !(r.amount && r.amount > 0)) {
      warnings.push(`第 ${i + 1} 筆缺少${!r.date ? '日期' : '金額'}，已略過：${r.direction} ${r.remark.join(' ').slice(0, 30)}`);
      return;
    }
    const summary = r.remark.join(' ').slice(0, 60);
    rows.push({ date: r.date, direction: r.direction, amount: r.amount, ...(summary ? { summary } : {}) });
  });

  if (drafts.length === 0) warnings.push('沒有找到任何「帳務異動-轉出／轉入」的明細列；請確認傳進來的是信件內文。');
  if (expected !== null && rows.length !== expected) {
    warnings.push(`信件寫有 ${expected} 筆，但只解析出 ${rows.length} 筆，請人工檢查（可能有信件沒傳完整，或格式改了）。`);
  }
  return { rows, expected, warnings };
}
