// 對帳修正（2026-12-11）。用法：
//   node fix-ledger.mjs plan  <snapshot.json> <out-dir>   → 模擬，產生 fixed.json / apply.sql，不寫入任何東西
//   node fix-ledger.mjs verify <snapshot.json> <out-dir>  → 寫入後重新讀出，檢查是否和 fixed.json 一致
// snapshot.json = wrangler d1 execute --json 的輸出（SELECT data_json, updated_at ...）
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const [mode, snapPath, outDir] = process.argv.slice(2);
const TARGET_BANK = 7851;
const NOTE = '對帳補記 2026-12-11（玉山 11/1–12/9 對帳）';

function readSnap(p) {
  const j = JSON.parse(fs.readFileSync(p, 'utf8').replace(/^﻿/, ''));
  const row = j[0].results[0];
  return { data: JSON.parse(row.data_json), updatedAt: row.updated_at, raw: row.data_json };
}
function balances(d) {
  const b = { bank: d.settings.openingBank, cash: d.settings.openingCash };
  const openMs = Date.parse(d.settings.openingAt ?? '1970-01-01T00:00:00Z');
  for (const t of d.transactions) {
    if (t.deletedAt) continue;
    if (Number.isFinite(openMs) && Date.parse(t.occurredAt) < openMs) continue;
    if (t.type === 'expense') b[t.accountId] -= t.amount;
    else if (t.type === 'income' || t.type === 'adjustment') b[t.accountId] += t.amount;
    else if (t.type === 'transfer') { b[t.accountId] -= t.amount; if (t.toAccountId) b[t.toAccountId] += t.amount; }
  }
  return { bank: Math.round(b.bank * 100) / 100, cash: Math.round(b.cash * 100) / 100 };
}
const die = (m) => { console.error('中止：' + m); process.exit(1); };

// 要軟刪除的既有紀錄（id → 預期金額／帳戶），任何一筆對不上就中止
const TO_DELETE = {
  // 11/1 之後銀行的手動校正（都是在補漏帳，這次改成補上真正的交易）
  '9008fa74-be64-41e9-be04-1982b7c40001': [13, 'bank'],
  'd90f5674-57f8-4148-a6e0-6fe1920a0001': [13, 'bank'],
  '10c02581-9613-41ed-ac97-8f7590e80007': [3, 'bank'],
  'cd39b8fc-b8ef-42b4-b0b7-e56840c20001': [-679, 'bank'],
  'ebea3b05-e4bf-4176-8994-3a65b6ff0002': [-130, 'bank'],
  '44c0c5a8-9b99-4d35-8e12-9c354d210001': [-36, 'bank'],
  '4bc7d684-5b3c-426e-a06d-19e8e0080001': [-543, 'bank'],
  '1e01787e-3ebe-403d-b9bc-2820afee0001': [5, 'bank'],
  '75192aba-2a4f-4a03-9bbc-ce20cf790001': [674, 'bank'],
  '8eb2eadf-6f5e-4767-9947-9e2b9ce40003': [-216, 'bank'],
  // Claude 訂閱記成 662，銀行實扣 630＋9
  '1aea1935-21fb-47b6-b4f7-6f24b9370009': [662, 'bank'],
  'ec3246c7-c481-4e58-ab34-5a2390dd0002': [662, 'bank'],
  '7a0ced40-ea77-4aa5-bb62-01f825d50002': [662, 'bank'],
  // 11/9 兩筆轉帳手續費記在現金
  '6d0ccbc1-d220-454d-8bf9-170552560001': [10, 'cash'],
  '387df25c-94ee-4c16-b50e-0a0ca8d20001': [10, 'cash'],
};
const tpe = (date, time = '12:00:00') => new Date(`${date}T${time}+08:00`).toISOString();

function blank(over) {
  return {
    id: crypto.randomUUID(), amount: 0, type: 'expense', method: 'bank_transfer', category: '轉帳', merchant: null,
    note: NOTE, accountId: 'bank', toAccountId: null, payeeId: null, frontendSlot: null, bankSlot: null,
    idempotencyKey: null, isLocked: true, mergedMetadata: null, timeSource: 'manual', affectsBudget: true,
    isAdvance: false, deletedAt: null, occurredAt: '', createdAt: '', ...over,
  };
}

function plan(d, now) {
  const before = balances(d);
  const byId = new Map(d.transactions.map((t) => [t.id, t]));
  for (const [id, [amt, acct]] of Object.entries(TO_DELETE)) {
    const t = byId.get(id);
    if (!t) die(`找不到 ${id}`);
    if (t.amount !== amt || t.accountId !== acct) die(`${id} 金額或帳戶已改變（${t.amount}/${t.accountId}）`);
    if (t.deletedAt) die(`${id} 已經被刪除了`);
  }
  if (before.bank !== TARGET_BANK) die(`修正前銀行餘額是 ${before.bank}，不是 ${TARGET_BANK}，帳本在這之後有變動，請重新對帳`);
  if (d.transactions.some((t) => t.note === NOTE)) die('看起來已經套用過這次修正了');

  const add = [];
  const out = (date, amount, merchant) => add.push(blank({ amount, merchant, occurredAt: tpe(date), createdAt: now }));
  const inc = (date, amount, merchant) =>
    add.push(blank({ type: 'income', amount, merchant, category: '轉帳收入', occurredAt: tpe(date), createdAt: now }));
  out('2026-11-21', 359, '轉帳給 潘*杏');
  out('2026-11-21', 450, '轉帳給 潘*杏');
  out('2026-11-23', 1094, '轉帳（中信銀行）');
  inc('2026-11-23', 540, '轉入（國世銀）');
  out('2026-11-30', 1215, '轉帳（中華郵政）');
  inc('2026-11-30', 2000, '轉入（中華郵政）');
  out('2026-12-05', 237, '轉帳給 潘*杏');
  // 12/7 被誤刪的 50 元車費（銀行 12/8 臺北大眾）
  add.push(blank({ amount: 50, method: 'debit_card', merchant: '車費', category: '車費', occurredAt: '2026-12-06T18:58:46.758Z', createdAt: now }));
  // Claude 訂閱改成銀行實扣金額
  for (const id of ['1aea1935-21fb-47b6-b4f7-6f24b9370009', 'ec3246c7-c481-4e58-ab34-5a2390dd0002', '7a0ced40-ea77-4aa5-bb62-01f825d50002']) {
    const o = byId.get(id);
    add.push(blank({ amount: 639, method: 'debit_card', merchant: 'Claude（含海外手續費）', category: o.category ?? '訂閱', occurredAt: o.occurredAt, createdAt: now }));
  }
  // 手續費改記銀行
  for (const id of ['6d0ccbc1-d220-454d-8bf9-170552560001', '387df25c-94ee-4c16-b50e-0a0ca8d20001']) {
    const o = byId.get(id);
    add.push(blank({ amount: 10, method: 'other', merchant: '轉帳手續費', category: '手續費', occurredAt: o.occurredAt, createdAt: now }));
  }
  // 現金：今天已校正成實際金額，手續費移走的 20 元用一筆校正抵掉，現金餘額不變
  add.push(blank({ type: 'adjustment', amount: -20, accountId: 'cash', method: 'other', merchant: '對帳：手續費改記銀行', category: '未歸類支出', affectsBudget: false, occurredAt: now, createdAt: now }));

  const next = structuredClone(d);
  for (const t of next.transactions) if (TO_DELETE[t.id]) t.deletedAt = now;
  next.transactions.push(...add);
  const mid = balances(next);
  const residual = Math.round((TARGET_BANK - mid.bank) * 100) / 100;
  if (Math.abs(residual) > 200) die(`補完後銀行是 ${mid.bank}，和 ${TARGET_BANK} 差 ${residual}，差太多，不寫入`);
  if (residual !== 0) {
    next.transactions.push(blank({
      type: 'adjustment', amount: residual, method: 'other', affectsBudget: false, occurredAt: now, createdAt: now,
      merchant: residual < 0 ? '對帳：未記錄支出' : '對帳：未記錄收入', category: residual < 0 ? '未歸類支出' : '未歸類收入',
      note: `${NOTE}：海外刷卡手續費、ATM 存款差額等小額差異`,
    }));
  }
  const after = balances(next);
  if (after.bank !== TARGET_BANK) die(`模擬結果銀行 ${after.bank} ≠ ${TARGET_BANK}`);
  if (after.cash !== before.cash) die(`模擬結果現金 ${after.cash} ≠ 原本 ${before.cash}`);
  return { next, before, mid, residual, after, added: next.transactions.length - d.transactions.length };
}

function toSql(json, updatedAt, now) {
  const q = (s) => s.replace(/'/g, "''");
  const lines = [`INSERT OR REPLACE INTO ledger_snapshot (id, data_json, updated_at) VALUES ('staging-fix', '', '${now}');`];
  for (let i = 0; i < json.length; i += 12000) {
    lines.push(`UPDATE ledger_snapshot SET data_json = data_json || '${q(json.slice(i, i + 12000))}' WHERE id = 'staging-fix';`);
  }
  lines.push(
    `UPDATE ledger_snapshot SET data_json = (SELECT data_json FROM ledger_snapshot WHERE id = 'staging-fix'), updated_at = '${now}' ` +
      `WHERE id = 'default' AND updated_at = '${q(updatedAt)}' AND json_valid((SELECT data_json FROM ledger_snapshot WHERE id = 'staging-fix'));`,
  );
  lines.push(`DELETE FROM ledger_snapshot WHERE id = 'staging-fix';`);
  return lines.join('\n') + '\n';
}

const snap = readSnap(snapPath);
fs.mkdirSync(outDir, { recursive: true });
if (mode === 'plan') {
  const now = new Date().toISOString();
  const r = plan(snap.data, now);
  const json = JSON.stringify(r.next);
  fs.writeFileSync(path.join(outDir, 'fixed.json'), json);
  fs.writeFileSync(path.join(outDir, 'apply.sql'), toSql(json, snap.updatedAt, now));
  console.log(JSON.stringify({ before: r.before, afterCorrections: r.mid, residualAdjustment: r.residual, after: r.after, transactionsAdded: r.added, deleted: Object.keys(TO_DELETE).length, snapshotUpdatedAt: snap.updatedAt }, null, 1));
} else if (mode === 'verify') {
  const want = fs.readFileSync(path.join(outDir, 'fixed.json'), 'utf8');
  const got = snap.raw;
  const b = balances(snap.data);
  console.log(JSON.stringify({ identical: got === want, balances: b, updatedAt: snap.updatedAt }, null, 1));
  if (b.bank !== TARGET_BANK) process.exit(2);
} else die('mode 要是 plan 或 verify');
