import React, { useState } from 'react';
import { Text, View } from 'react-native';
import { findSimilarTx, taipeiLocalToIso } from '../../core';
import type { AccountId, AiInboxItem } from '../../core';
import { CellBox, FormRow } from './ui/FormRow';
import { Button, Section } from './ui/List';
import { Segmented } from './ui/Segmented';
import { useLedger } from '../store/useLedger';
import { type, usePalette } from '../theme';

const toLocalText = (iso: string) => new Date(Date.parse(iso) + 8 * 3600_000).toISOString().slice(0, 16).replace('T', ' ');

function AiRow({ item }: { item: AiInboxItem }) {
  const { data, confirmAiItem, rejectAiItem } = useLedger();
  const c = usePalette();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [amount, setAmount] = useState(String(item.amount));
  const [name, setName] = useState(item.item);
  const [category, setCategory] = useState(item.category ?? '');
  const [account, setAccount] = useState<AccountId>(item.account);
  const [timeText, setTimeText] = useState(toLocalText(item.occurredAt));

  const parsedTime = taipeiLocalToIso(timeText) ?? null;
  const amt = Number(amount);
  const similar =
    Number.isFinite(amt) && parsedTime ? findSimilarTx(data.transactions, { amount: amt, account, occurredAt: parsedTime }) : null;
  const sign = item.kind === 'income' ? '+' : '−';
  const label = item.source === 'reconcile' ? '對帳' : '口頭';

  const confirm = async () => {
    if (!parsedTime) return;
    setBusy(true);
    try {
      await confirmAiItem(item.id, {
        amount: amt,
        item: name,
        category: category.trim() || null,
        account,
        occurredAt: parsedTime,
      });
    } finally {
      setBusy(false);
    }
  };

  return (
    <View>
      <CellBox>
        <Text style={[type.body, { color: c.label, fontWeight: '600' }]} onPress={() => setOpen((v) => !v)}>
          {item.kind === 'income' ? '收入' : '支出'} {sign}${item.amount.toLocaleString()}　{item.item}
        </Text>
        <Text style={[type.footnote, { color: c.secondaryLabel, marginTop: 2 }]}>
          {account === 'bank' ? '銀行' : '現金'}・{timeText}・AI 補記（{label}）{item.note ? `・${item.note}` : ''}
        </Text>
        {similar ? (
          <Text style={[type.footnote, { color: c.negative, marginTop: 2 }]}>
            ⚠️ 帳本在前後一天已有一筆同金額（{similar.merchant ?? similar.category ?? '未命名'}），確認前請先看是不是重複。
          </Text>
        ) : null}
        {!open ? (
          <Text style={[type.footnote, { color: c.accent, marginTop: 6 }]} onPress={() => setOpen(true)}>
            點一下可修改內容
          </Text>
        ) : null}
      </CellBox>
      {open ? (
        <View>
          <FormRow label="金額" value={amount} onChangeText={(v) => setAmount(v.replace(/[^0-9.]/g, ''))} keyboardType="decimal-pad" />
          <FormRow label="品項" value={name} onChangeText={setName} />
          <FormRow label="分類" value={category} onChangeText={setCategory} placeholder={item.kind === 'income' ? '收入' : '其他'} />
          <FormRow label="時間" value={timeText} onChangeText={setTimeText} placeholder="YYYY-MM-DD HH:mm" autoCapitalize="none" />
          <CellBox>
            <Segmented
              options={[
                { value: 'cash' as AccountId, label: '現金' },
                { value: 'bank' as AccountId, label: '銀行' },
              ]}
              value={account}
              onChange={setAccount}
            />
          </CellBox>
        </View>
      ) : null}
      <CellBox>
        <View style={{ flexDirection: 'row', gap: 10 }}>
          <View style={{ flex: 1 }}>
            <Button title="拒絕" variant="gray" size="medium" disabled={busy} onPress={() => rejectAiItem(item.id)} />
          </View>
          <View style={{ flex: 2 }}>
            <Button
              title={busy ? '處理中…' : '確認記帳'}
              size="medium"
              disabled={busy || !parsedTime || !(amt > 0)}
              onPress={confirm}
            />
          </View>
        </View>
      </CellBox>
    </View>
  );
}

/** 總覽上的「AI 送來 N 筆待確認」卡片；沒有待確認就不顯示。 */
export function AiInboxCard() {
  const { aiInbox } = useLedger();
  if (aiInbox.length === 0) return null;
  return (
    <Section header={`AI 送來 ${aiInbox.length} 筆待確認`} footer="確認前不會入帳；可以先修改金額、品項、分類、時間與帳戶。">
      {aiInbox.map((it) => (
        <AiRow key={it.id} item={it} />
      ))}
    </Section>
  );
}
