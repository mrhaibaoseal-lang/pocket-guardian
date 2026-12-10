"""玉山 CSV vs ImbrokeAF 帳本（D1 data_json）逐筆對帳。唯讀，不改任何資料。
用法: python reconcile.py bank.csv ledger.json
ledger.json 可為 wrangler d1 execute --json 的輸出，或直接是 data_json 內容。"""
import csv, json, sys
from collections import defaultdict
from datetime import datetime, timedelta, timezone

TPE = timezone(timedelta(hours=8))

def load_ledger(path):
    j = json.load(open(path, encoding='utf-8-sig'))
    if isinstance(j, list):  # wrangler --json
        j = json.loads(j[0]['results'][0]['data_json'])
    if 'data' in j and 'transactions' not in j:
        j = j['data']
    return j

def main(bank_path, ledger_path):
    bank = list(csv.DictReader(open(bank_path, encoding='utf-8-sig')))
    data = load_ledger(ledger_path)
    start, end = min(b['日期'] for b in bank), max(b['日期'] for b in bank)
    app = []
    for t in data['transactions']:
        if t.get('deletedAt') or t.get('accountId') != 'bank':
            continue
        d = datetime.fromisoformat(t['occurredAt'].replace('Z', '+00:00')).astimezone(TPE).date().isoformat()
        if not (start <= d <= end):
            continue
        if t['type'] == 'expense' or (t['type'] == 'transfer' and t.get('accountId') == 'bank'):
            dirn = '轉出'
        elif t['type'] == 'income' or (t['type'] == 'transfer' and t.get('toAccountId') == 'bank'):
            dirn = '轉入'
        else:
            continue  # adjustment 另列
        app.append({'d': d, 'dir': dirn, 'amt': round(abs(t['amount'])), 'label': t.get('merchant') or t.get('category') or '', 'id': t['id']})
    pool = defaultdict(list)
    for a in app:
        pool[(a['d'], a['dir'], a['amt'])].append(a)
    missing = []
    for b in bank:
        k = (b['日期'], b['方向'], int(b['金額_NTD']))
        if pool[k]:
            pool[k].pop(); continue
        # 容許 App 記在前一天/後一天（時區或通知延遲）
        d0 = datetime.fromisoformat(b['日期'])
        hit = None
        for off in (1, -1):
            k2 = ((d0 + timedelta(days=off)).date().isoformat(), b['方向'], int(b['金額_NTD']))
            if pool[k2]:
                hit = pool[k2].pop(); break
        if hit:
            print(f"日期差一天：銀行 {b['日期']} / App {hit['d']} {b['方向']} {b['金額_NTD']} {b['備註摘要']}")
        else:
            missing.append(b)
    print(f"\n== 銀行有、App 沒有：{len(missing)} 筆，合計 {sum(int(b['金額_NTD']) for b in missing)} ==")
    for b in missing:
        print(f"  {b['日期']} {b['方向']} {b['金額_NTD']:>6} {b['備註摘要']}  {b['重複註記']}")
    extra = [a for v in pool.values() for a in v]
    print(f"\n== App 有、銀行沒有：{len(extra)} 筆 ==")
    for a in sorted(extra, key=lambda x: x['d']):
        print(f"  {a['d']} {a['dir']} {a['amt']:>6} {a['label']}  ({a['id']})")
    adj = [t for t in data['transactions'] if t['type'] == 'adjustment' and not t.get('deletedAt')]
    print(f"\n== 校正餘額紀錄：{len(adj)} 筆 ==")
    for t in adj:
        print(f"  {t['occurredAt'][:10]} {t['amount']} {t.get('merchant')}")
    evs = [e for e in data.get('events', []) if e.get('status') == 'duplicate']
    print(f"\n== 被判定為重複而略過的通知（events，最多保留 30 天）：{len(evs)} 筆 ==")
    for e in evs:
        p = e.get('parsed') or {}
        print(f"  {e['receivedAt']} {p.get('kind')} {p.get('amount')} 原因：{e.get('reason')}")

if __name__ == '__main__':
    main(sys.argv[1], sys.argv[2])
