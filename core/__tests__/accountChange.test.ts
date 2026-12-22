import { describe, expect, it } from 'vitest';
import { computeBalances, createAtm, createManualExpense, emptyLedger, MemoryLedger } from '..';

/** Taipei local time -> ISO. */
const tw = (s: string) => new Date(`${s}+08:00`).toISOString();
/** What the 玉山 push hands to the shortcut: app name + title, no 摘要. */
const push = (dir: '存' | '提', amount: string) => ({ text: `玉山銀行\n台幣帳戶金額異動～${dir}台幣${amount}元` });
const card = (amount: number) => ({ text: `玉山銀行\n簽帳金融卡消費${amount}元通知` });
const ledger = () => new MemoryLedger(emptyLedger());
const live = (l: MemoryLedger) => l.data.transactions.filter((t) => !t.deletedAt);
const bank = (l: MemoryLedger) => computeBalances(l.data.settings, l.data.transactions).bank;

describe('玉山帳戶異動推播（只有標題）', () => {
  it('平常時間的「提」記成轉帳、「存」記成轉入', () => {
    const l = ledger();
    const start = bank(l);
    expect(l.ingest(null, push('提', '1,005'), tw('2026-12-16T21:30:00')).status).toBe('new_tx');
    expect(l.ingest(null, push('提', '70'), tw('2026-12-19T17:51:00')).status).toBe('new_tx');
    expect(l.ingest(null, push('存', '100'), tw('2026-12-18T11:16:00')).status).toBe('new_tx');
    expect(bank(l)).toBe(start - 975);
    expect(live(l).map((t) => t.type)).toEqual(['expense', 'expense', 'income']);
  });

  it('下午 1 點多的刷卡請款不重複記，13:29 的轉帳照記', () => {
    const l = ledger();
    l.ingest(null, card(234), tw('2026-12-19T16:54:00'));
    for (const amount of ['332', '234', '4']) {
      expect(l.ingest(null, push('提', amount), tw('2026-12-21T13:11:00')).status).toBe('ignored');
    }
    expect(l.ingest(null, push('提', '100'), tw('2026-12-17T13:29:00')).status).toBe('new_tx');
    expect(live(l).map((t) => t.amount)).toEqual([234, 100]);
  });

  it('手機離線、晚到的刷卡請款不會變成轉帳', () => {
    const l = ledger();
    l.ingest(null, card(234), tw('2026-12-19T16:54:00'));
    const r = l.ingest(null, push('提', '234'), tw('2026-12-21T15:40:00'));
    expect(r.status).toBe('parse_failed');
    expect(r.reason).toContain('12-19');
    expect(live(l)).toHaveLength(1);
  });

  it('當天剛刷過同金額的卡，不影響轉帳', () => {
    const l = ledger();
    l.ingest(null, card(100), tw('2026-12-19T10:00:00'));
    expect(l.ingest(null, push('提', '100'), tw('2026-12-19T18:00:00')).status).toBe('new_tx');
  });

  it('ATM：先記或通知先到，都只算一次', () => {
    const at = tw('2026-12-19T18:00:00');
    const atm = () => createAtm({ transfer: 'a', fee: 'f' }, 'withdraw', 1000, 5, at);
    const first = ledger();
    const start = bank(first);
    first.addAtm(atm(), at);
    expect(first.ingest(null, push('提', '1,005'), at).status).toBe('ignored');
    expect(bank(first)).toBe(start - 1005);

    const later = ledger();
    later.ingest(null, push('提', '1,005'), at);
    later.addAtm(atm(), at);
    expect(bank(later)).toBe(start - 1005);

    const deposit = ledger();
    deposit.addAtm(createAtm({ transfer: 'a', fee: 'f' }, 'deposit', 500, 0, at), at);
    expect(deposit.ingest(null, push('存', '500'), at).status).toBe('ignored');
  });

  it('已手動記的轉帳會合併，不會多一筆', () => {
    const l = ledger();
    const at = tw('2026-12-20T20:18:00');
    l.upsert(createManualExpense({ id: 'm', amount: 200, method: 'bank_transfer', merchant: '還錢', occurredAt: at, now: at }));
    l.ingest(null, push('提', '200'), tw('2026-12-20T20:20:00'));
    expect(live(l)).toHaveLength(1);
  });

  it('詳細內容頁的截圖文字（摘要：行銀非約跨轉）用銀行時間記轉帳', () => {
    const l = ledger();
    const text = '詳細內容\n台幣帳戶金額異動~提台幣200元\n帳號：末五碼83151\n交易時間：2026–12–20 20:20:45\n存提：提\n摘要：行銀非約跨轉\n金額：台幣200元\n開通「行動銀行驗證碼」功能';
    const r = l.ingest(null, { text }, tw('2026-12-22T18:06:00'));
    expect(r.status).toBe('new_tx');
    expect(r.transaction?.occurredAt).toBe(tw('2026-12-20T20:20:45'));
  });
});
