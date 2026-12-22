import { taipeiLocalToIso, taipeiMinutes } from './time';
import type { EventSource, ParsedEvent } from './types';

export interface RawInput {
  text?: string | null;
  /** Structured fields, e.g. from the iOS 27 Wallet ("錢包") automation. */
  merchant?: string | null;
  amount?: number | string | null;
  /** Optional base64-encoded screenshot image for Cloudflare Workers AI Vision recognition. */
  imageBase64?: string | null;
}

const BASE64_IMAGE_RE = /^(?:data:image\/[a-zA-Z0-9.+-]+;base64,)?(?:iVBORw0KGgo|\/9j\/)[A-Za-z0-9+/=\s]{100,}$/;

export function isBase64ImageString(s: string | null | undefined): boolean {
  if (!s) return false;
  return BASE64_IMAGE_RE.test(s.trim());
}

const FULLWIDTH_DIGITS = /[０-９]/g;

/** Normalise OCR / notification text: full-width digits & symbols, CRLF. */
export function normalizeText(text: string): string {
  return text
    .replace(FULLWIDTH_DIGITS, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
    .replace(/[＄]/g, '$')
    .replace(/[，]/g, ',')
    .replace(/[：]/g, ':')
    // 玉山 prints dates with an en dash (2026–12–20).
    .replace(/(\d)[‐‑‒–—−](?=\d)/g, '$1-')
    .replace(/\r\n?/g, '\n')
    .trim();
}

/**
 * Mask long bank account numbers (9-16 digits) in raw text before saving to the
 * event inbox, keeping only the last 5 digits (e.g. "0123456724126" -> "****24126").
 */
export function maskSensitiveText(text: string): string {
  return text.replace(/\b\d{4,11}(\d{5})\b/g, '****$1');
}

/** Detect non-TWD foreign currency tokens (e.g. US$10.00, ¥1,000, EUR 20). */
const FOREIGN_CURRENCY_RE =
  /(?:US\$|USD|HK\$|HKD|JP¥|JPY|¥|￥|EUR|€|GBP|£|KRW|₩|AUD|A\$|CAD|C\$|SGD|S\$|CHF|CNY|RMB)\s*\d[\d,]*(?:\.\d{1,2})?/i;

export function detectForeignCurrency(input: string | number | null | undefined): string | null {
  if (input === null || input === undefined || typeof input === 'number') return null;
  const norm = normalizeText(String(input));
  const m = norm.match(FOREIGN_CURRENCY_RE);
  return m ? m[0].trim() : null;
}

/** Convert a numeric or standalone TWD string to an integer amount in TWD, avoiding float drift or multi-line OCR digit concatenation. */
function toNumber(s: string | number | null | undefined): number | null {
  if (s === null || s === undefined) return null;
  if (typeof s === 'number') {
    const rounded = Math.round(s);
    return Number.isFinite(rounded) && rounded > 0 && rounded <= 10_000_000 ? rounded : null;
  }
  const str = normalizeText(String(s)).trim();
  if (!str || str.includes('\n')) return null;
  if (detectForeignCurrency(str)) return null;
  // Match only a standalone amount / TWD currency token, never clock times (10:29) or full sentences
  const m = str.match(
    /^(?:NT\$|NTD|TWD|新[台臺]幣|[台臺]幣|\$)?\s*(\d{1,3}(?:,\d{3})+|\d{1,7})(?:\.\d{1,2})?\s*(?:元|TWD|NTD)?$/i,
  );
  if (!m) return null;
  const n = Math.round(Number(m[1].replace(/,/g, '')));
  return Number.isFinite(n) && n > 0 && n <= 10_000_000 ? n : null;
}

/**
 * True when a string passed into `merchant` is actually full OCR text, a bank notification,
 * or a combined "商家 數量" block rather than a bare store name.
 */
function looksLikeFullTextPayload(s: string): boolean {
  if (!s) return false;
  if (s.includes('\n') || s.length > 24) return true;
  if (
    /(交易成功|轉帳|消費|扣款|付款|通知|擷取|螢幕|快照|智慧入帳|靠北我錢呢|ImbrokeAF|BrokeAF|Cloudflare|Webhook|執行時顯示|搜尋|自己帳號|轉入對象|玉山|星期[一二三四五六日天]|上午|下午|晚上|凌晨|\d{1,2}:\d{2})/i.test(
      s,
    )
  ) {
    return true;
  }
  if (/^(.+?)\s+(?:NT\$|NTD|TWD|新[台臺]幣|[台臺]幣|\$)?\s*(\d{1,3}(?:,\d{3})+|\d{1,7})(?:\.\d{1,2})?\s*元?$/i.test(s)) {
    return true;
  }
  return false;
}

/**
 * Normalise Shortcut inputs so that even if the user passes `螢幕上的文字`, `已擷取的文字`,
 * `通知`, or `文字 (商家 數量)` into `amount` and/or `merchant` while leaving `text` empty,
 * the parser routes the full text accurately without concatenating OCR digits.
 */
export function normalizeRawInput(raw: RawInput): RawInput {
  const rawTextTrim = (raw.text ?? '').trim();
  const textIsImage = isBase64ImageString(rawTextTrim);
  const t = textIsImage ? '' : normalizeText(rawTextTrim);
  const imageBase64 = raw.imageBase64 ?? (textIsImage ? rawTextTrim : null);
  const amtStr =
    raw.amount !== null && raw.amount !== undefined ? normalizeText(String(raw.amount)) : '';
  const merchStr = normalizeText(raw.merchant ?? '');

  if (!t) {
    // 1. User selected the exact same variable (e.g. 已擷取的文字 / 通知 / 文字) in both amount & merchant
    if (amtStr && merchStr && amtStr === merchStr) {
      return { text: amtStr, amount: null, merchant: null, imageBase64 };
    }
    // 2. User passed full text / "商家 數量" into `amount` (not a standalone number)
    if (amtStr && toNumber(raw.amount) === null && !detectForeignCurrency(amtStr)) {
      const keepMerchant =
        merchStr && merchStr !== amtStr && !looksLikeFullTextPayload(merchStr) ? merchStr : null;
      return { text: amtStr, amount: null, merchant: keepMerchant, imageBase64 };
    }
    // 3. User passed full OCR / notification / "商家 數量" into `merchant` while `amount` is empty
    if (!amtStr && merchStr && looksLikeFullTextPayload(merchStr)) {
      return { text: merchStr, amount: null, merchant: null, imageBase64 };
    }
  }

  return {
    text: t || null,
    amount: raw.amount ?? null,
    merchant: merchStr || null,
    imageBase64,
  };
}

const OTP_KEYWORDS = /(驗證碼|認證碼|動態密碼|一次性密碼|OTP|交易密碼|安全碼)/i;
const MONEY_KEYWORDS = /(消費|轉帳|金額|元|\$|入帳|扣款|付款|交易成功|轉帳成功)/;

/**
 * True if the text looks like a one-time password. OTP messages are dropped
 * and never stored. Uses standard non-lookbehind regex for Hermes compatibility.
 */
export function looksLikeOtp(text: string): boolean {
  if (OTP_KEYWORDS.test(text)) return true;
  const sixDigits = /(?:^|[^\d*])\d{6}(?!\d)/.test(text);
  return sixDigits && !MONEY_KEYWORDS.test(text);
}

const REFUND = /(退款|退貨|退刷|取消交易|沖正)/;

/**
 * Promotional campaign patterns: matches conditional promos ("滿 1,000 送 100")
 * or registration/lottery ads ("立即登錄", "抽獎"), without blocking real
 * spend notifications that happen to mention cashback ("消費 NT$320，享 1% 回饋").
 */
const PROMO_CAMPAIGN_RE =
  /(?:滿\s*[\d,]+\s*(?:元)?\s*(?:送|贈|享|折)|立即登錄|活動登錄|登錄活動|抽獎|優惠券|折扣碼|禮券|購物金|刷卡金|活動期間|立即申請|紅利點數|免費領|限時優惠)/;

const REAL_TX_MARKERS =
  /(簽帳金融卡消費|金融卡消費|信用卡消費|消費通知|扣款通知|轉帳通知|交易成功|轉帳成功|轉帳金額|轉入對象|轉入帳號|自己帳號)/;

/** Strip previous shortcut dialog banners if the user took a screenshot while an alert was on screen. */
function stripShortcutDialogNoise(text: string): string {
  return text
    .split('\n')
    .filter((l) => !/(未入帳\s*:|已記\s+|已合併\s+|已略過重複|轉帳畫面中找不到金額|錢包通知中找不到金額)/.test(l))
    .join('\n');
}

function base(source: EventSource, receivedAt: string): ParsedEvent {
  return {
    kind: 'unknown',
    source,
    amount: null,
    merchant: null,
    location: null,
    occurredAt: receivedAt,
    timeSource: 'notification_received',
    payeeBankCode: null,
    payeeSuffix: null,
    ownSuffix: null,
    confidence: 'high',
    evidence: null,
    reason: '',
  };
}

function isInvalidMerchantCandidate(s: string): boolean {
  const t = s.trim();
  if (!t || t.length > 28) return true;
  if (/(銀行|BANK|Apple\s*Pay|Wallet|錢包|智慧入帳|靠北我錢呢|ImbrokeAF|BrokeAF|擷取|螢幕|快照|通知|Cloudflare|Webhook|執行時顯示|搜尋)/i.test(t)) {
    return true;
  }
  if (/(?:^|\s)(?:星期[一二三四五六日天]|週[一二三四五六日天]|上午|下午|晚上|凌晨|充電中)(?:\s|$)/.test(t)) {
    return true;
  }
  if (/\d{1,2}:\d{2}/.test(t) || /^\d+$/.test(t)) return true;
  return false;
}

/**
 * Wallet (Apple Pay / iOS 27 "錢包" automation) notification or Shortcut input.
 * Supports:
 * 1. Structured fields (`amount` + `merchant`)
 * 2. Combined "文字" block containing `商家 數量` on 1 or 2 lines (e.g. "7-ELEVEN 85", "全家 NT$85")
 * 3. Currency-prefixed lines ($81.00 / NT$81)
 */
function parseWallet(p: ParsedEvent, text: string, raw: RawInput): ParsedEvent {
  const res: ParsedEvent = { ...p, source: 'wallet' };

  const foreignToken = detectForeignCurrency(raw.amount ?? null) ?? detectForeignCurrency(text);
  if (foreignToken) {
    return {
      ...res,
      kind: 'unknown',
      merchant: raw.merchant?.trim() ? raw.merchant.trim().slice(0, 24) : null,
      confidence: 'low',
      evidence: foreignToken,
      reason: `偵測到外幣交易（${foreignToken}），請於收件匣確認折合台幣金額後補記`,
    };
  }

  const structuredAmount = toNumber(raw.amount ?? null);
  if (structuredAmount) {
    const cleanMerch =
      raw.merchant?.trim() && !isInvalidMerchantCandidate(raw.merchant)
        ? raw.merchant.trim()
        : null;
    return {
      ...res,
      kind: 'card_spend',
      amount: structuredAmount,
      merchant: cleanMerch,
      confidence: 'high',
      evidence: String(raw.amount),
      reason: '錢包交易（結構化欄位）',
    };
  }

  if (raw.merchant?.trim() && !text.trim()) {
    const mTrim = raw.merchant.trim();
    if (/^(影像|圖片|照片|螢幕快照|Image|Photo|Screenshot)$/i.test(mTrim)) {
      return {
        ...res,
        kind: 'unknown',
        merchant: null,
        confidence: 'low',
        reason: '未收到文字內容',
      };
    }
    const shortMerchant = mTrim.replace(/\s+/g, ' ').slice(0, 18);
    return {
      ...res,
      kind: 'unknown',
      merchant: shortMerchant,
      confidence: 'low',
      reason: `僅收到商家「${shortMerchant}」，待補記金額`,
    };
  }

  const cleaned = stripShortcutDialogNoise(text);

  // 1. Single-line "商家 數量" from iOS 27 Wallet "文字 (商家 數量)" block (supports store names with digits like 7-ELEVEN, 85度C)
  const singleLineWallet = cleaned.match(
    /^([^\n]+?)\s+(?:NT\$|NTD|TWD|新[台臺]幣|[台臺]幣|\$)?\s*(\d{1,3}(?:,\d{3})+|\d{1,6})(?:\.\d{1,2})?\s*(?:元|TWD|NTD)?$/i,
  );
  if (singleLineWallet) {
    const candidateMerchant = singleLineWallet[1].trim();
    const candidateAmount = toNumber(singleLineWallet[2]);
    if (candidateAmount && !isInvalidMerchantCandidate(candidateMerchant)) {
      return {
        ...res,
        kind: 'card_spend',
        amount: candidateAmount,
        merchant: raw.merchant?.trim() || candidateMerchant,
        confidence: 'high',
        evidence: singleLineWallet[0],
        reason: '錢包交易（商家＋數量）',
      };
    }
  }

  // 2. Two-line "商家\n數量" from iOS 27 Wallet "文字" block
  const rawLines = cleaned
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  if (rawLines.length === 2) {
    const line1Merchant = rawLines[0];
    const line2Amount = toNumber(rawLines[1]);
    if (line2Amount && !isInvalidMerchantCandidate(line1Merchant)) {
      return {
        ...res,
        kind: 'card_spend',
        amount: line2Amount,
        merchant: raw.merchant?.trim() || line1Merchant,
        confidence: 'high',
        evidence: rawLines[1],
        reason: '錢包交易（商家＋數量）',
      };
    }
  }

  const amountMatch =
    cleaned.match(/(?:NT\$|NTD|TWD|新[台臺]幣|[台臺]幣|\$)\s*(\d{1,3}(?:,\d{3})+|\d{1,7})(?:\.\d{1,2})?/i) ??
    cleaned.match(/(?:消費|付款|扣款|金額)\s*[:：]?\s*(?:NT\$|\$)\s*(\d{1,3}(?:,\d{3})+|\d{1,7})(?:\.\d{1,2})?/i);

  const amount = toNumber(amountMatch?.[1]);
  const matchedToken = amountMatch?.[0] ?? null;

  if (!amount) return { ...res, confidence: 'low', reason: '畫面中未偵測到交易或轉帳金額' };

  const lines = rawLines
    .filter((l) => !/(銀行|BANK|Apple\s*Pay|Wallet|錢包)/i.test(l))
    .map((l) => (matchedToken && l.includes(matchedToken) ? l.replace(matchedToken, '').trim() : l))
    .filter(Boolean);
  let merchant: string | null = raw.merchant?.trim() || null;
  let location: string | null = null;
  if (!merchant && lines.length > 0) {
    const [head, ...rest] = lines[0].split(',');
    const candidate = head.trim();
    if (candidate && !isInvalidMerchantCandidate(candidate)) {
      merchant = candidate;
      location = rest.join(',').trim() || null;
    }
  }
  return {
    ...res,
    kind: 'card_spend',
    amount,
    merchant,
    location,
    confidence: 'high',
    evidence: matchedToken,
    reason: '錢包通知',
  };
}

/**
 * e.Fingo / Bank push notification, e.g.
 * - "簽帳金融卡消費 81元通知"
 * - "【玉山銀行】您於 10/28 簽帳金融卡消費新臺幣 81 元"
 * - "消費 NT$320，享 1% 回饋"
 */
function parseEfingo(p: ParsedEvent, text: string): ParsedEvent {
  const res: ParsedEvent = { ...p, source: 'efingo' };
  const cleaned = stripShortcutDialogNoise(text);

  const foreignToken = detectForeignCurrency(cleaned);
  if (foreignToken) {
    return {
      ...res,
      kind: 'unknown',
      confidence: 'low',
      evidence: foreignToken,
      reason: `偵測到外幣交易（${foreignToken}），請於收件匣確認折合台幣金額後補記`,
    };
  }

  if (PROMO_CAMPAIGN_RE.test(cleaned) && !REAL_TX_MARKERS.test(cleaned)) {
    return {
      ...res,
      kind: 'ignored',
      confidence: 'high',
      reason: '偵測到行銷或回饋活動訊息，已自動略過',
    };
  }

  // Only match single-line notifications with explicit currency/元, never matching across newlines into a date year like 2026/10/24
  const transferIn = cleaned.match(
    /(?:轉入|存入|入帳|收到轉帳)[^\d\n]{0,20}?(?:(?:新[台臺]幣|[台臺]幣|NT\$?|TWD|NTD|\$)\s*(\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,2})?\s*(?:元)?|(\d{1,3}(?:,\d{3})+|\d+)\s*元)/i,
  );
  if (transferIn) {
    const amt = toNumber(transferIn[1] ?? transferIn[2]);
    const suffix = cleaned.match(/(?:末[五四]碼|帳號)\s*[:：*]*\s*(\d{4,5})/)?.[1] ?? null;
    if (amt) {
      return {
        ...res,
        kind: 'transfer_in',
        amount: amt,
        payeeSuffix: suffix,
        confidence: 'high',
        evidence: transferIn[0],
        reason: '玉山轉入入帳通知',
      };
    }
  }

  const transfer =
    cleaned.match(
      /(?:轉帳|轉出|匯款)[^\d\n]{0,20}?(?:(?:新[台臺]幣|[台臺]幣|NT\$?|TWD|NTD|\$)\s*(\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,2})?\s*(?:元)?|(\d{1,3}(?:,\d{3})+|\d+)\s*元)/i,
    ) ??
    cleaned.match(
      /(?:轉帳|轉出|匯款)[\s\S]{0,24}?(?:金額)\s*[:：]?\s*(?:新[台臺]幣|[台臺]幣|NT\$?|TWD|NTD|\$)?[ \t]*(\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,2})?/i,
    );
  if (transfer) {
    const amt = toNumber(transfer[1] ?? transfer[2]);
    const suffix = cleaned.match(/(?:末[五四]碼|帳號)\s*[:：*]*\s*(\d{4,5})/)?.[1] ?? null;
    if (amt) {
      return {
        ...res,
        kind: 'transfer_out',
        amount: amt,
        payeeSuffix: suffix,
        confidence: 'high',
        evidence: transfer[0],
        reason: '玉山轉帳通知',
      };
    }
  }

  const spend =
    cleaned.match(
      /(?:消費|刷卡|簽帳|扣款|付款)[^\d\n]{0,20}?(?:新[台臺]幣|[台臺]幣|NT\$?|TWD|NTD|\$)?\s*(\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,2})?\s*元/i,
    ) ??
    cleaned.match(
      /(?:消費|刷卡|簽帳|扣款|付款)[^\d\n]{0,20}?(?:新[台臺]幣|[台臺]幣|NT\$|TWD|NTD|\$)\s*(\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,2})?/i,
    );
  if (spend) {
    const amt = toNumber(spend[1]);
    if (amt) {
      return {
        ...res,
        kind: 'card_spend',
        amount: amt,
        confidence: 'high',
        evidence: spend[0],
        reason: '玉山金融卡消費通知',
      };
    }
  }

  return { ...res, kind: 'ignored', confidence: 'low', reason: '不是消費或轉帳通知（可能是行銷訊息），已略過' };
}

const TRANSFER_PAGE_KEYWORDS =
  /(交易成功|轉帳成功|交易完成|轉帳完成|付款成功|扣款成功|轉出成功|已完成轉帳|轉帳結果|交易結果|轉帳明細|交易明細|網路非約轉帳|約定轉帳|跨行轉帳|行動銀行轉帳|ATM轉帳|轉帳留言|存摺備註|轉帳給此帳號|轉帳金額|交易金額|付款金額|扣款金額|轉出金額|轉入金額|存入金額|實付金額|轉入對象|轉入帳號|收款帳號|對方帳號|自己帳號|轉出帳號|扣款帳號)/;

const TRANSFER_HEADER_ANCHOR =
  /(交易成功|轉帳成功|交易完成|轉帳完成|付款成功|扣款成功|轉出成功|已完成轉帳|轉帳結果|交易結果|轉帳明細|交易明細|網路非約轉帳|約定轉帳|跨行轉帳|行動銀行轉帳|ATM轉帳)/;

const TRANSFER_FIELD_ANCHOR =
  /(轉帳金額|交易金額|付款金額|扣款金額|轉出金額|轉入金額|存入金額|實付金額|匯款金額|提款金額|總金額|轉入對象|轉入帳號|收款帳號|對方帳號|自己帳號|轉出帳號|扣款帳號|轉帳留言|存摺備註|銀行代號)/;

const BALANCE_OR_FEE_LABEL_ONLY =
  /^(?:手續費|交易手續費|跨行手續費|優惠|手續費優惠|減免|折抵|點數折抵|可用餘額|帳戶餘額|餘額|結餘|交易序號|序號|銀行代號|銀行代號\/?|帳號)\s*[:：/]?$/;

function isBankCodeOrNameLine(line: string): boolean {
  const t = line.trim();
  if (
    /^\d{3}[ \t]*[\u4e00-\u9fa5A-Za-z]{2,}/.test(t) &&
    !/^\d{3}[ \t]*(?:轉帳|交易|轉入|自己|收款|扣款|手續費|金額|元)/.test(t)
  ) {
    return true;
  }
  if (/(?:銀行|商銀|郵政|中華郵政|郵局|信用合作社|信合社|農會|漁會|BANK|LINE\s*Bank|街口|一卡通|iPASS|全支付|全盈)/i.test(t)) {
    return true;
  }
  return false;
}

function isDateOrTimeLine(line: string): boolean {
  const t = line.trim();
  if (taipeiLocalToIso(t) !== null) return true;
  if (/^\d{1,2}:\d{2}(?::\d{2})?$/.test(t)) return true;
  if (/(?:20\d{2}|1\d{2})\s*(?:[-/.]|年)\s*\d{1,2}\s*(?:[-/.]|月)\s*\d{1,2}/.test(t)) return true;
  if (/^\d{1,2}\s*(?:[/]|月)\s*\d{1,2}\s*日?(?:\s+\d{1,2}:\d{2})?$/.test(t)) return true;
  return false;
}

function isMaskedAccountLine(line: string): boolean {
  return /[*＊•·●xX\-]{2,}\s*\d{3,6}/.test(line) || /\b\d{9,16}\b/.test(line);
}

function isFeeOrOtherLabelLine(line: string): boolean {
  return /^(?:手續費|交易手續費|跨行手續費|優惠|手續費優惠|減免|折抵|點數折抵|可用餘額|帳戶餘額|餘額|交易序號|序號|備註|交易備註|留言)\b/.test(
    line.trim(),
  );
}

function isAmountLabelOnly(line: string): boolean {
  return /^(?:轉帳|交易|付款|扣款|轉出|實付|總|匯款|提款)?金額\s*[:：]?$/.test(line.trim());
}

function parseStandaloneAmountLine(line: string, nextLine?: string): number | null {
  const l = line.trim();
  if (!l) return null;
  if (isDateOrTimeLine(l) || isMaskedAccountLine(l) || isBankCodeOrNameLine(l) || isFeeOrOtherLabelLine(l)) {
    return null;
  }
  const m = l.match(/^(?:NT\$|NTD|TWD|\$|新[台臺]幣|[台臺]幣)?\s*(\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,2})?\s*(?:元|TWD|NTD)?$/i);
  if (!m) return null;
  const rawDigits = m[1].replace(/,/g, '');
  if (/^\d{3}$/.test(rawDigits) && nextLine && isBankCodeOrNameLine(nextLine) && !/^\d{3}/.test(nextLine.trim())) {
    return null;
  }
  return toNumber(m[1]);
}

const FEE_LABEL_ONLY = /^(?:交易|跨行|轉帳)?手續費\s*[:：]?$/;
const FEE_SAME_LINE =
  /^(?:交易|跨行|轉帳)?手續費\s*[:：]?\s*(?:NT\$|NTD|TWD|\$|新[台臺]幣)?\s*(\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,2})?\s*(?:元|TWD|NTD)?$/i;
const FEE_FREE_SAME_LINE = /^(?:交易|跨行|轉帳)?手續費\s*[:：]?\s*(?:免收|免費|減免|無|-+)$/;
/** Label-only lines whose value is a standalone number in a two-column (labels, then values) layout. */
const NUMERIC_VALUE_LABEL = /^(?:(?:轉帳|交易|付款|扣款|轉出|實付|總|匯款|提款)?金額|(?:交易|跨行|轉帳)?手續費)\s*[:：]?$/;
const ANY_LABEL_ONLY =
  /^(?:(?:轉帳|交易|付款|扣款|轉出|實付|總|匯款|提款)?金額|(?:交易|跨行|轉帳)?手續費|轉入對象|轉入帳號|收款帳號|對方帳號|自己帳號|轉出帳號|扣款帳號|付款帳號|可用餘額|帳戶餘額|交易序號|銀行代號|轉帳留言|存摺備註)\s*[:：]?$/;

/**
 * Extract the transfer fee (手續費) from a transfer result screen.
 * Supports "手續費 15 元", vertical "手續費\n15", and the two-column layout where all
 * labels come first and the values follow in the same order.
 */
function extractTransferFee(lines: string[]): number | null {
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (FEE_FREE_SAME_LINE.test(line)) return 0;
    const same = line.match(FEE_SAME_LINE);
    if (same) return toNumber(same[1]);
    if (!FEE_LABEL_ONLY.test(line)) continue;

    // Vertical layout: value right below the label.
    const next = lines[i + 1];
    if (next !== undefined && !ANY_LABEL_ONLY.test(next)) {
      if (/^(?:免收|免費|減免|無)$/.test(next)) return 0;
      const v = parseStandaloneAmountLine(next);
      if (v !== null) return v;
    }

    // Two-column layout: find this label's position among the numeric labels of the label run,
    // then take the value at the same position among the numbers after the run.
    let runStart = i;
    while (runStart > 0 && ANY_LABEL_ONLY.test(lines[runStart - 1])) runStart--;
    let runEnd = i;
    while (runEnd + 1 < lines.length && ANY_LABEL_ONLY.test(lines[runEnd + 1])) runEnd++;
    let ordinal = 0;
    for (let j = runStart; j < i; j++) if (NUMERIC_VALUE_LABEL.test(lines[j])) ordinal++;
    const values: number[] = [];
    for (let j = runEnd + 1; j < lines.length && values.length <= ordinal; j++) {
      const v = parseStandaloneAmountLine(lines[j], lines[j + 1]);
      if (v !== null) values.push(v);
    }
    if (values[ordinal] !== undefined) return values[ordinal];
    return null;
  }
  return null;
}

function parseOwnSuffixList(ownSuffix: string): string[] {
  return ownSuffix
    .split(/[,，\s/]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function parseTransferPage(p: ParsedEvent, text: string, ownSuffix: string): ParsedEvent {
  const res: ParsedEvent = { ...p, source: 'transfer_page' };
  const cleaned = stripShortcutDialogNoise(text);

  if (!TRANSFER_PAGE_KEYWORDS.test(cleaned)) {
    return { ...res, confidence: 'low', reason: '不像轉帳或交易成功畫面' };
  }

  const headerMatch = cleaned.match(TRANSFER_HEADER_ANCHOR) ?? cleaned.match(TRANSFER_FIELD_ANCHOR);
  const bodyText =
    headerMatch && headerMatch.index !== undefined ? cleaned.slice(headerMatch.index) : cleaned;

  const iso = taipeiLocalToIso(bodyText, p.occurredAt) ?? taipeiLocalToIso(cleaned, p.occurredAt);

  const suffixes: string[] = [];
  for (const m of bodyText.matchAll(
    /(?:[*＊•·●xX\-]{2,}\s*(\d{3,6})|(?:^|[^\d*＊•·●xX\-])\d{4,11}(\d{5})(?!\d))/g,
  )) {
    const suf = m[1] ?? m[2];
    if (suf) suffixes.push(suf);
  }

  const bankCodes = [
    ...bodyText.matchAll(
      /(?:^|[^\d])(\d{3})(?:[ \t]*(?!(?:元|轉帳|交易|轉入|自己|收款|扣款|手續費))[\u4e00-\u9fa5A-Za-z]{2,}|[ \t]*\/)/g,
    ),
  ].map((m) => m[1]);

  const ownSuffixes = parseOwnSuffixList(ownSuffix);
  const targetBlockMatch = bodyText.match(
    /(?:轉入對象|轉入帳號|收款帳號|對方帳號)\s*[:：]?([\s\S]{1,140}?)(?=(?:自己帳號|轉出帳號|扣款帳號|付款帳號|手續費|可用餘額|帳戶餘額|$))/,
  );
  const targetBlock = targetBlockMatch?.[1] ?? '';
  const explicitTargetMatch = targetBlock.match(
    /(?:[*＊•·●xX\-]{2,}\s*(\d{3,6})|(?:^|[^\d*＊•·●xX\-])\d{4,11}(\d{5})(?!\d))/,
  );
  const explicitTargetSuffix = explicitTargetMatch?.[1] ?? explicitTargetMatch?.[2] ?? null;

  let payeeSuffix: string | null = null;
  let ownFound: string | null = null;
  let payeeIdx = -1;
  suffixes.forEach((s, i) => {
    if (ownSuffixes.includes(s) && !ownFound && s !== explicitTargetSuffix && suffixes.length > 1) {
      ownFound = s;
    } else if (!payeeSuffix) {
      payeeSuffix = s;
      payeeIdx = i;
    }
  });
  if (explicitTargetSuffix) {
    payeeSuffix = explicitTargetSuffix;
  }

  const lines = bodyText
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);

  let amount: number | null = null;
  let evidence: string | null = null;

  for (const line of lines) {
    if (isFeeOrOtherLabelLine(line)) continue;
    const sameLineMatch = line.match(
      /^(?:轉帳|交易|付款|扣款|轉出|實付|總|匯款|提款)?金額\s*[:：]?\s*(.+)$/i,
    );
    if (sameLineMatch) {
      const rhs = sameLineMatch[1].trim();
      const val = parseStandaloneAmountLine(rhs);
      if (val !== null) {
        amount = val;
        evidence = line;
        break;
      }
    }
  }

  if (!amount) {
    const amtLabelIdx = lines.findIndex(isAmountLabelOnly);
    if (amtLabelIdx >= 0) {
      let unconsumedNumericLabelsBefore = 0;
      for (let i = 0; i < amtLabelIdx; i++) {
        if (/^(?:手續費|交易手續費|跨行手續費|優惠|減免|折抵)\s*[:：]?$/.test(lines[i])) {
          unconsumedNumericLabelsBefore++;
        } else if (parseStandaloneAmountLine(lines[i], lines[i + 1]) !== null && unconsumedNumericLabelsBefore > 0) {
          unconsumedNumericLabelsBefore--;
        }
      }
      const candidatesAfterLabel: Array<{ val: number; raw: string }> = [];
      for (let i = amtLabelIdx + 1; i < lines.length; i++) {
        const val = parseStandaloneAmountLine(lines[i], lines[i + 1]);
        if (val !== null) {
          candidatesAfterLabel.push({ val, raw: lines[i] });
        }
      }
      const picked = candidatesAfterLabel[unconsumedNumericLabelsBefore] ?? candidatesAfterLabel[0];
      if (picked) {
        amount = picked.val;
        evidence = picked.raw;
      }
    }
  }

  if (!amount) {
    for (let i = 0; i < lines.length; i++) {
      // Never scan past "帳戶餘額" / "可用餘額" at the bottom of passbook detail screens
      if (/^(?:可用餘額|帳戶餘額|餘額|結餘)\b/.test(lines[i])) break;
      if (isFeeOrOtherLabelLine(lines[i]) || BALANCE_OR_FEE_LABEL_ONLY.test(lines[i])) continue;
      // Do not pick the number immediately following "手續費" / "銀行代號"
      if (i > 0 && BALANCE_OR_FEE_LABEL_ONLY.test(lines[i - 1])) continue;
      if (/^\d{3}\s*\/$/.test(lines[i])) continue;
      // Strip leading +/- or OCR-captured circle badge "存" / "提" before the amount
      const signedLine = lines[i].replace(/^(?:[+-]|[（(【\[]?\s*[存提支]\s*[）)】\]]?)\s*/, '');
      const val = parseStandaloneAmountLine(signedLine, lines[i + 1]);
      if (val !== null) {
        amount = val;
        evidence = lines[i];
        break;
      }
    }
  }

  // Detect counterparty name / note in passbook detail or transfer target layout
  let counterpartyName: string | null = null;
  const noteIdx = lines.findIndex((l) => /^(?:轉帳留言|存摺備註|對方戶名|轉入戶名|收款人|匯款人)$/.test(l));
  if (noteIdx >= 0 && lines[noteIdx + 1]) {
    const candidate = lines[noteIdx + 1].trim();
    if (
      candidate &&
      !/^(?:轉帳留言|存摺備註|銀行代號|帳號|帳戶餘額|轉帳給此帳號|無|-+)$/.test(candidate) &&
      !isMaskedAccountLine(candidate)
    ) {
      counterpartyName = candidate;
    }
  }
  if (!counterpartyName && targetBlock) {
    const nameInTarget = targetBlock.match(
      /(?:^|[\s:：])([\u4e00-\u9fa5][Oo0○◯〇*＊•·●][\u4e00-\u9fa5]{1,2})(?=\s|$)/,
    );
    if (nameInTarget) {
      counterpartyName = nameInTarget[1].trim();
    }
  }
  if (!counterpartyName) {
    const firstAcctLineIdx = lines.findIndex((l) => isMaskedAccountLine(l));
    const searchEnd = firstAcctLineIdx >= 0 ? firstAcctLineIdx : lines.length;
    for (let i = 0; i < searchEnd; i++) {
      if (/^(?:自己帳號|轉出帳號|扣款帳號)/.test(lines[i])) break;
      const m = lines[i].match(
        /^(?:(?:轉入對象|轉入帳號|收款帳號|對方帳號)\s*[:：]?\s*)?([\u4e00-\u9fa5][Oo0○◯〇*＊•·●][\u4e00-\u9fa5]{1,2})$/,
      );
      if (m) {
        counterpartyName = m[1];
        break;
      }
    }
  }

  // Determine whether this screen is an incoming transfer (轉入/存) vs outgoing transfer (轉出/提):
  // NOTE: "轉帳給此帳號" appears at the bottom of BOTH incoming (存) and outgoing (提) passbook detail
  // screens in E.SUN Bank, so we MUST NOT use "轉帳給此帳號" alone to assume incoming transfer!
  const hasExplicitDepositBadge =
    lines.some((l) => /^[（(【\[]?\s*存\s*[）)】\]]?(?:\s+\d[\d,]*)?$/.test(l)) ||
    /(?:^|\n)[ \t]*存[ \t]+(?=\d)/.test(bodyText);
  const hasExplicitWithdrawBadge =
    lines.some((l) => /^[（(【\[]?\s*(?:提|支)\s*[）)】\]]?(?:\s+\d[\d,]*)?$/.test(l)) ||
    /(?:^|\n)[ \t]*(?:提|支)[ \t]+(?=\d)/.test(bodyText);
  const hasMaskedSenderName =
    counterpartyName !== null && /^[\u4e00-\u9fa5A-Za-z][Oo0○◯〇*＊•·●][\u4e00-\u9fa5A-Za-z]{1,3}$/.test(counterpartyName);

  const hasIncomingMarkers =
    hasExplicitDepositBadge ||
    /(轉入金額|存入金額|收款金額|收到轉帳|轉帳存入|跨行轉入|匯入金額)/.test(bodyText) ||
    lines.some((l) => /^\+\s*(?:NT\$|\$)?\s*\d/.test(l)) ||
    (/(轉帳給此帳號|帳戶餘額)/.test(bodyText) && hasMaskedSenderName && !hasExplicitWithdrawBadge);
  const hasOutgoingTargetMarkers =
    hasExplicitWithdrawBadge ||
    /(轉入對象|轉入帳號|收款帳號|扣款金額|轉出金額|跨行轉出|轉帳支出)/.test(bodyText) ||
    lines.some((l) => /^-\s*(?:NT\$|\$)?\s*\d/.test(l));
  const isIncomingTransfer = hasIncomingMarkers && !hasOutgoingTargetMarkers;

  if (!amount) return { ...res, confidence: 'low', reason: '轉帳畫面中找不到金額' };

  const resolvedBankCode =
    payeeIdx >= 0 ? bankCodes[payeeIdx] ?? bankCodes[0] ?? null : bankCodes[0] ?? null;

  // Fees in Taiwan are at most a few dozen dollars; anything larger (or ≥ amount) is a misread.
  const rawFee = extractTransferFee(lines);
  const fee = rawFee !== null && rawFee >= 0 && rawFee <= 1000 && rawFee < amount ? rawFee : null;

  if (isIncomingTransfer) {
    const senderLabel = [
      counterpartyName,
      payeeSuffix ? `****${payeeSuffix}` : null,
    ]
      .filter(Boolean)
      .join(' ');
    return {
      ...res,
      kind: 'transfer_in',
      amount,
      merchant: senderLabel ? `轉入：${senderLabel}` : '轉帳收入',
      occurredAt: iso ?? p.occurredAt,
      timeSource: iso ? 'absolute' : 'notification_received',
      payeeSuffix,
      payeeBankCode: resolvedBankCode,
      ownSuffix: ownFound,
      confidence: 'high',
      evidence,
      reason: iso ? '玉山轉入明細畫面' : '轉入畫面（以收到時間入帳）',
    };
  }

  return {
    ...res,
    kind: 'transfer_out',
    amount,
    merchant: counterpartyName,
    occurredAt: iso ?? p.occurredAt,
    timeSource: iso ? 'absolute' : 'notification_received',
    payeeSuffix,
    payeeBankCode: resolvedBankCode,
    ownSuffix: ownFound,
    fee,
    confidence: 'high',
    evidence,
    reason: iso ? '玉山轉帳成功畫面' : '轉帳成功畫面（以收到時間入帳）',
  };
}

/**
 * Parse structured JSON or key-value output produced by iOS 27 Shortcuts "使用模型 (Use Model)"
 * or Cloudflare Workers AI.
 */
export function parseAiStructuredText(
  p: ParsedEvent,
  text: string,
): ParsedEvent | null {
  const trimmed = text.trim();
  // 1. JSON block from AI model
  const jsonMatch = trimmed.match(/\{[\s\S]*?"kind"\s*:[\s\S]*?\}/);
  if (jsonMatch) {
    try {
      const obj = JSON.parse(jsonMatch[0]) as {
        kind?: string;
        amount?: number | string | null;
        merchant?: string | null;
        payeeBankCode?: string | null;
        payeeSuffix?: string | null;
        occurredAt?: string | null;
        reason?: string | null;
        fee?: number | string | null;
      };
      const amt = toNumber(obj.amount ?? null);
      const aiFee = toNumber(obj.fee ?? null);
      const iso = obj.occurredAt ? taipeiLocalToIso(obj.occurredAt, p.occurredAt) : null;
      if (obj.kind === 'non_transaction' || obj.kind === 'unknown') {
        return {
          ...p,
          kind: 'unknown',
          amount: null,
          confidence: 'high',
          reason: obj.reason || '畫面中未偵測到交易或轉帳金額',
        };
      }
      if (amt && (obj.kind === 'transfer_in' || obj.kind === 'income')) {
        return {
          ...p,
          kind: 'transfer_in',
          source: 'transfer_page',
          amount: amt,
          merchant: obj.merchant?.trim().replace(/^轉入:/, '轉入：') || null,
          payeeBankCode: obj.payeeBankCode ?? null,
          payeeSuffix: obj.payeeSuffix ?? null,
          occurredAt: iso ?? p.occurredAt,
          timeSource: iso ? 'absolute' : 'notification_received',
          confidence: 'high',
          evidence: `AI:${amt}`,
          reason: obj.reason || 'AI 辨識轉入入帳',
        };
      }
      if (amt && (obj.kind === 'transfer_out' || obj.kind === 'internal_transfer')) {
        return {
          ...p,
          kind: 'transfer_out',
          source: 'transfer_page',
          amount: amt,
          merchant: obj.merchant?.trim() || null,
          payeeBankCode: obj.payeeBankCode ?? null,
          payeeSuffix: obj.payeeSuffix ?? null,
          occurredAt: iso ?? p.occurredAt,
          timeSource: iso ? 'absolute' : 'notification_received',
          fee: aiFee !== null && aiFee > 0 && aiFee <= 1000 && aiFee < amt ? aiFee : null,
          confidence: 'high',
          evidence: `AI:${amt}`,
          reason: 'AI 辨識轉帳支出',
        };
      }
      if (obj.kind === 'ignored') {
        return {
          ...p,
          kind: 'ignored',
          amount: amt,
          confidence: 'high',
          reason: obj.reason || '非消費通知，已略過',
        };
      }
      if (amt && (obj.kind === 'card_spend' || obj.kind === 'expense')) {
        return {
          ...p,
          kind: 'card_spend',
          amount: amt,
          merchant: obj.merchant?.trim() || null,
          occurredAt: iso ?? p.occurredAt,
          timeSource: iso ? 'absolute' : 'notification_received',
          confidence: 'high',
          evidence: `AI:${amt}`,
          reason: obj.reason || 'AI 辨識一般消費',
        };
      }
    } catch {
      // Fall through to normal parser
    }
  }
  return null;
}
/**
 * 玉山「台幣帳戶金額異動」通知（存／提）。這種通知的頁尾常有「行動銀行驗證碼」廣告字樣，
 * 必須在驗證碼判斷之前處理，否則整則會被當成驗證碼丟掉。
 * - 存：一律記成轉入收入（ATM／現金存款除外）。
 * - 提：有摘要時，只有轉帳類才記成轉出；刷卡由「簽帳金融卡消費」通知負責，避免重複記帳。
 * - 提、但沒有摘要（推播只有標題一行）：刷卡請款固定在下午 1 點多整批跳，那段時間略過；
 *   其他時間當作轉出，記帳前再由 resolveAccountChange 和刷卡、ATM 紀錄比對。
 * 通知的金額是銀行實際扣款，跨行轉帳時已含手續費。
 */
export const ACCOUNT_CHANGE_REASON = '玉山帳戶異動通知';
/** Same notification as pushed to the lock screen: title only, so no 摘要 to tell a transfer from a card. */
export const ACCOUNT_CHANGE_TITLE_ONLY = '玉山帳戶異動通知（沒有摘要）';
/** 刷卡請款整批入帳的時段（台灣時間，實測 13:07～13:14）；13:29 已經有真的轉帳，所以不能再寬。 */
const CARD_SETTLEMENT_FROM_MIN = 13 * 60;
const CARD_SETTLEMENT_TO_MIN = 13 * 60 + 25;
const ACCOUNT_CHANGE_HEAD =
  /(?:帳戶)?金額異動[^\n\d]{0,6}?(存|提)\s*(?:新?[台臺]幣|NT\$?|TWD)?\s*(\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,2})?\s*元/;
const ACCOUNT_CHANGE_TRANSFER_MEMO = /(轉帳|匯款|轉出|轉入|跨行|非約|約定|網銀|行動銀行|ATM轉)/;
const ACCOUNT_CHANGE_CASH_MEMO = /(現金|無卡|存款機|ATM存|ATM提|提款)/;

/** True for a 玉山「台幣帳戶金額異動」notification, whatever it turns out to be. */
export function looksLikeAccountChange(text: string): boolean {
  return ACCOUNT_CHANGE_HEAD.test(text) || (/金額異動/.test(text) && /存提\s*[:：]\s*(存|提)/.test(text));
}

export function parseAccountChange(p: ParsedEvent, text: string): ParsedEvent | null {
  const head = text.match(ACCOUNT_CHANGE_HEAD);
  const dirField = text.match(/存提\s*[:：]\s*(存|提)/);
  const amtField = text.match(/(?:^|\n)\s*金額\s*[:：]\s*(?:新?[台臺]幣|NT\$?|TWD)?\s*(\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,2})?/);
  if (!head && !(dirField && amtField && /金額異動/.test(text))) return null;
  const dir = head?.[1] ?? dirField?.[1];
  const amount = toNumber(head?.[2] ?? amtField?.[1] ?? null);
  if (!dir || !amount) return null;

  const timeStr = text.match(/交易時間\s*[:：]\s*([^\n]+)/)?.[1] ?? '';
  const iso = timeStr ? taipeiLocalToIso(timeStr, p.occurredAt) : null;
  const memo = text.match(/摘要\s*[:：]\s*([^\n]+)/)?.[1]?.trim() ?? null;
  const res: ParsedEvent = {
    ...p,
    source: 'efingo',
    amount,
    occurredAt: iso ?? p.occurredAt,
    timeSource: iso ? 'absolute' : 'notification_received',
    confidence: 'high',
    evidence: head?.[0] ?? `${dirField?.[0]} ${amtField?.[0]}`,
    reason: ACCOUNT_CHANGE_REASON,
  };
  if (memo && ACCOUNT_CHANGE_CASH_MEMO.test(memo)) {
    return { ...res, kind: 'ignored', amount: null, reason: `帳戶異動（${memo}），存提款請用 App 的 ATM 記錄` };
  }
  const minutes = taipeiMinutes(res.occurredAt);
  const inCardBatch = minutes >= CARD_SETTLEMENT_FROM_MIN && minutes < CARD_SETTLEMENT_TO_MIN;
  if (dir === '存') {
    if (memo) return { ...res, kind: 'transfer_in', merchant: `轉入（${memo}）` };
    return { ...res, kind: 'transfer_in', reason: ACCOUNT_CHANGE_TITLE_ONLY, merchant: inCardBatch ? '刷卡退款' : null };
  }
  if (!memo && !inCardBatch) {
    return { ...res, kind: 'transfer_out', reason: ACCOUNT_CHANGE_TITLE_ONLY, merchant: null };
  }
  if (memo && ACCOUNT_CHANGE_TRANSFER_MEMO.test(memo)) {
    return { ...res, kind: 'transfer_out', merchant: null };
  }
  return {
    ...res,
    kind: 'ignored',
    amount: null,
    reason: memo
      ? `帳戶支出異動（${memo}），刷卡由消費通知記帳，已略過避免重複`
      : '下午 1 點多的整批扣款是刷卡請款，消費當下已記過，已略過避免重複',
  };
}

export function parseEvent(
  source: EventSource,
  rawInput: RawInput,
  receivedAt: string,
  ownSuffix: string,
): ParsedEvent {
  const p = base(source, receivedAt);
  try {
    const raw = normalizeRawInput(rawInput);
    const text = normalizeText(raw.text ?? '');

    if (text) {
      const aiStructured = parseAiStructuredText(p, text);
      if (aiStructured) return aiStructured;
    }

    if (/^(影像|圖片|照片|螢幕快照|Image|Photo|Screenshot)$/i.test(text.trim())) {
      return {
        ...p,
        kind: 'unknown',
        confidence: 'low',
        reason: '未收到文字內容',
      };
    }

    if (text) {
      const accountChange = parseAccountChange(p, text);
      if (accountChange) return accountChange;
    }

    if (text && looksLikeOtp(text)) {
      return { ...p, kind: 'otp', reason: '驗證碼已略過' };
    }
    if (text && REFUND.test(text)) {
      return { ...p, reason: '退款或取消交易，請手動確認' };
    }
    if (source === 'manual') {
      return { ...p, reason: '手動記帳' };
    }

    const foreignInRaw = detectForeignCurrency(raw.amount ?? null);
    if (foreignInRaw) {
      return parseWallet(p, text, raw);
    }

    if (toNumber(raw.amount ?? null)) {
      return parseWallet(p, text, raw);
    }

    if (raw.merchant?.trim() && !text) {
      return parseWallet(p, text, raw);
    }

    if (!text) {
      return {
        ...p,
        kind: 'ignored',
        confidence: 'low',
        reason: '未收到文字內容',
      };
    }

    if (PROMO_CAMPAIGN_RE.test(text) && !REAL_TX_MARKERS.test(text)) {
      return {
        ...p,
        kind: 'ignored',
        confidence: 'high',
        reason: '行銷活動訊息，已略過',
      };
    }

    const foreignInText = detectForeignCurrency(text);
    if (foreignInText) {
      return {
        ...p,
        kind: 'unknown',
        confidence: 'low',
        evidence: foreignInText,
        reason: `外幣交易（${foreignInText}），待補記台幣金額`,
      };
    }

    const runParser = (s: EventSource): ParsedEvent => {
      switch (s) {
        case 'wallet':
          return parseWallet(p, text, raw);
        case 'efingo':
          return parseEfingo(p, text);
        case 'transfer_page':
          return parseTransferPage(p, text, ownSuffix);
        default:
          return { ...p, reason: '手動來源不經過解析器' };
      }
    };

    if (
      /(轉入對象|轉入帳號|收款帳號|自己帳號|轉出帳號|網路非約轉帳|約定轉帳|轉帳留言|存摺備註|轉帳給此帳號|[*＊•·●]{3,}\s*\d{3,6})/.test(
        text,
      )
    ) {
      const res = runParser('transfer_page');
      if (res.kind === 'ignored' || res.amount !== null) return res;
    }

    if (/簽帳金融卡|金融卡消費|信用卡消費|e\.?Fingo/i.test(text)) {
      const res = runParser('efingo');
      if (res.kind === 'ignored' || res.amount !== null) return res;
    }

    const detected = guessSource(text);
    const primary = detected ?? source;
    const primaryRes = runParser(primary);
    if (primaryRes.amount !== null && primaryRes.kind !== 'unknown' && primaryRes.kind !== 'ignored') {
      return primaryRes;
    }
    if (primary === 'efingo' && primaryRes.kind === 'ignored' && detected === 'efingo' && !/(?:NT\$|\$)\s*\d/.test(text)) {
      return primaryRes;
    }

    const fallbackOrder: EventSource[] = ['transfer_page', 'efingo', 'wallet'];
    for (const candidateSource of fallbackOrder) {
      if (candidateSource === primary) continue;
      const res = runParser(candidateSource);
      if (res.amount !== null && res.kind !== 'unknown' && res.kind !== 'ignored') {
        return { ...res, confidence: candidateSource === detected ? 'high' : 'low' };
      }
    }

    if (/^(玉山銀行|玉山商業銀行|E\.?SUN\s*BANK)$/i.test(text.trim())) {
      return {
        ...p,
        kind: 'ignored',
        confidence: 'low',
        reason: '僅收到卡片名稱，未收到金額',
      };
    }

    if (!text.includes('金額異動') && (/再轉一筆/.test(text) || TRANSFER_HEADER_ANCHOR.test(text))) {
      return {
        ...p,
        kind: 'unknown',
        confidence: 'low',
        reason: '轉帳畫面沒有拍到金額，請往上捲再拍，或手動記一筆',
      };
    }

    // If it was a multi-line screenshot or unrecognized screen, return a concise 1-line reason
    if (text.includes('\n') || source === 'transfer_page') {
      return {
        ...p,
        kind: 'unknown',
        confidence: 'low',
        reason: '畫面中未偵測到交易或轉帳金額',
      };
    }

    return primaryRes ?? { ...p, confidence: 'low', reason: '畫面中未偵測到交易或轉帳金額' };
  } catch (err) {
    return {
      ...p,
      kind: 'unknown',
      confidence: 'low',
      reason: `解析器發生例外（已安全攔截並存入收件匣）：${err instanceof Error ? err.message : '未知錯誤'}`,
    };
  }
}

/**
 * Guess the source when a shortcut didn't say. Lets one generic shortcut work.
 */
export function guessSource(text: string): EventSource | null {
  const t = normalizeText(text);
  const lineCount = t.split('\n').filter(Boolean).length;
  if (/(轉入對象|轉入帳號|收款帳號|自己帳號|轉出帳號|網路非約轉帳|約定轉帳|轉帳留言|存摺備註|轉帳給此帳號)/.test(t)) {
    return 'transfer_page';
  }
  if (/簽帳金融卡|金融卡消費|e\.?Fingo/i.test(t)) return 'efingo';
  if (/(交易成功|轉帳成功|轉帳金額|付款成功|轉帳結果|交易明細)/.test(t)) return 'transfer_page';
  if (lineCount <= 4 && /(?:消費|刷卡|扣款|轉帳|轉出)\s*(?:新[台臺]幣|[台臺]幣|NT\$?)?\s*[\d,]+\s*元/.test(t)) {
    return 'efingo';
  }
  if (lineCount <= 4 && /(?:NT\$|\$)\s*[\d,]+/.test(t)) return 'wallet';
  const walletSingle = t.match(
    /^([^\n]+?)\s+(?:NT\$|NTD|TWD|新[台臺]幣|[台臺]幣|\$)?\s*(\d{1,3}(?:,\d{3})+|\d{1,6})(?:\.\d{1,2})?\s*(?:元|TWD|NTD)?$/i,
  );
  if (walletSingle && !isInvalidMerchantCandidate(walletSingle[1]) && toNumber(walletSingle[2]) !== null) {
    return 'wallet';
  }
  return null;
}
