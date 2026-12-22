import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { AppState } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Haptics from 'expo-haptics';
import { reloadWidgets } from '../../modules/widget-reloader';
import {
  buildSummary,
  clampedDate,
  createAtm,
  createIncome,
  createManualExpense,
  aiTxId,
  buildAutoTransaction,
  canAutoBook,
  buildAiTransaction,
  DEFAULT_SETTINGS,
  MemoryLedger,
  mergeLedgerData,
  sanitizeLedgerData,
  scold,
  taipeiDate,
  uuid,
} from '../../core';
import type {
  AccountId,
  AiConfirmEdits,
  AiInboxItem,
  DashboardSummary,
  DebtDirection,
  EventSource,
  IngestResult,
  LedgerData,
  Payee,
  PayMethod,
  RawInput,
  ScoldMode,
  ScoldResult,
  Settings,
  Subscription,
  Transaction,
} from '../../core';

const STORAGE_KEY = 'POCKET_GUARDIAN_LEDGER_V3_2_CLEAN';
const META_KEY = 'POCKET_GUARDIAN_META_V3_2';
// '1' = local ledger has changes the cloud has not confirmed yet; '0' = in sync.
// Missing (first launch after this was added) is treated as '1' when a local ledger exists,
// so a cloud copy that drifted under the old fire-and-forget upload gets repaired once.
const PENDING_PUSH_KEY = 'POCKET_GUARDIAN_PENDING_PUSH_V1';
// Ids removed for good on this phone (永久刪除／清空回收桶／刪收件匣) that the cloud may still hold.
// Cloud copies of these are dropped when merging, until a full upload confirms the cloud no longer has them.
const PURGED_KEY = 'POCKET_GUARDIAN_PURGED_IDS_V1';
// ImbrokeAF 助理 Worker 的網址（不是密語），重裝後只要再填 App 密語。
const DEFAULT_ASSISTANT_URL = 'https://imbroke-assistant.mr-haibaoseal.workers.dev';
// '1' = this phone has merged with the cloud ledger at least once; '0' = fresh install, not yet.
// Until then nothing is uploaded: blank settings here mean "not loaded yet", not "cleared".
const CLOUD_LINKED_KEY = 'POCKET_GUARDIAN_CLOUD_LINKED_V1';
const CLOUD_TIMEOUT_MS = 15000;
const PUSH_FAIL_NOTICE_AFTER = 3;

type CloudFailure = 'auth' | 'http' | 'bad';

class CloudSyncError extends Error {
  constructor(
    readonly kind: CloudFailure,
    readonly status?: number,
  ) {
    super(status ? `HTTP ${status}` : kind);
  }
}

/** Says why the cloud could not be read, so the banner points at the real cause. */
export function cloudFailureMessage(err: unknown): string {
  const suffix = '（目前使用本機離線帳本）';
  if (err instanceof CloudSyncError) {
    if (err.kind === 'auth') return `⚠️ 雲端拒絕連線：X-Ingest-Token 密語不對或沒填${suffix}`;
    if (err.kind === 'http') return `⚠️ 雲端回應錯誤 ${err.status}${suffix}`;
    return `⚠️ 雲端回傳的帳本格式不對${suffix}`;
  }
  if (err instanceof Error && err.name === 'AbortError') {
    return `⚠️ 雲端連線逾時（超過 ${CLOUD_TIMEOUT_MS / 1000} 秒）${suffix}`;
  }
  return `⚠️ 雲端連線失敗，請檢查網路${suffix}`;
}

async function fetchWithTimeout(url: string, init: RequestInit = {}): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CLOUD_TIMEOUT_MS);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

export interface AppMeta {
  workerUrl: string;
  ingestToken: string;
  /** ImbrokeAF 助理 Worker 網址與 App 密語（不是 INGEST_TOKEN，也不是 AI 密語）。 */
  assistantUrl: string;
  assistantToken: string;
  sidestoreRefreshedAt: string;
}

function createInitialDemoLedger(): LedgerData {
  return {
    settings: {
      ...DEFAULT_SETTINGS,
      openingBank: 0,
      openingCash: 0,
      monthlyBudget: 0,
      cycleStartDay: 1,
      safetyFloor: 0,
      hourlyWage: 0,
      bentoPrice: 0,
      ownAccountSuffix: '83151',
      piggyBankSaved: 0,
      resistedImpulseTotal: 0,
      lastSettledDate: null,
    },
    transactions: [],
    events: [],
    payees: [],
    subscriptions: [],
    debts: [],
  };
}

interface LedgerContextValue {
  data: LedgerData;
  summary: DashboardSummary;
  meta: AppMeta;
  lastUndoableTx: Transaction | null;
  lastToast: string | null;
  clearToast: () => void;
  clearUndo: () => void;
  setBannerPaused: (paused: boolean) => void;
  deleteInboxEvent: (eventId: string) => void;
  resolveInboxEvent: (eventId: string, amount: number, merchant?: string) => void;
  ingestShortcut: (source: EventSource | null, raw: RawInput, customTime?: string) => IngestResult;
  addQuickExpense: (
    amount: number,
    method: Exclude<PayMethod, 'atm' | 'other'>,
    category: string,
    merchant?: string,
    note?: string,
  ) => void;
  addIncome: (amount: number, accountId: AccountId, note: string) => void;
  addAtmTransfer: (direction: 'withdraw' | 'deposit', amount: number, fee: number) => void;
  reconcileAccount: (accountId: AccountId, actual: number, affectsBudget: boolean) => void;
  splitMergedTx: (id: string) => void;
  toggleAdvanceTx: (id: string) => void;
  updateTxCategory: (id: string, category: string) => void;
  softDeleteTx: (id: string) => void;
  restoreTx: (id: string) => void;
  hardDeleteTx: (id: string) => void;
  emptyTrash: () => void;
  runScold: (item: string, price: number, mode: ScoldMode) => ScoldResult;
  recordResistedImpulse: (item: string, price: number) => void;
  settleEveningPiggy: () => void;
  addSubscription: (name: string, amount: number, billingDay: number, autoPost: boolean) => void;
  toggleSubscription: (id: string) => void;
  deleteSubscription: (id: string) => void;
  addPayee: (bankCode: string, accountSuffix: string, displayName: string, defaultCategory: string) => void;
  deletePayee: (id: string) => void;
  addDebt: (input: {
    personName: string;
    direction: DebtDirection;
    amount: number;
    title: string;
    note?: string | null;
    accountSuffix?: string | null;
    dueDate?: string | null;
    syncAccountId?: AccountId | null;
  }) => void;
  settleDebt: (debtId: string, amount: number, accountId: AccountId | null, note?: string | null) => void;
  netPersonDebts: (personName: string) => void;
  convertTxToDebtSplit: (
    txId: string,
    splits: Array<{ personName: string; amount: number; accountSuffix?: string | null }>,
  ) => void;
  deleteDebt: (debtId: string) => void;
  updateSettings: (patch: Partial<Settings>) => void;
  updateMeta: (patch: Partial<AppMeta>) => void;
  syncFromCloud: () => Promise<void>;
  pushToCloud: () => Promise<void>;
  resetDemoData: () => void;
  /** 存檔讀完（設定、帳本都載入了）。深連結要等這個才動作。 */
  ready: boolean;
  aiInbox: AiInboxItem[];
  refreshAiInbox: () => Promise<void>;
  confirmAiItem: (id: string, edits: AiConfirmEdits) => Promise<boolean>;
  rejectAiItem: (id: string) => Promise<boolean>;
}

const LedgerContext = createContext<LedgerContextValue | null>(null);

export function LedgerProvider({ children }: { children: React.ReactNode }) {
  const [data, setData] = useState<LedgerData>(() => createInitialDemoLedger());
  const [meta, setMeta] = useState<AppMeta>({
    workerUrl: 'https://pocket-guardian-api.mr-haibaoseal.workers.dev',
    ingestToken: '',
    assistantUrl: DEFAULT_ASSISTANT_URL,
    assistantToken: '',
    sidestoreRefreshedAt: new Date().toISOString(),
  });
  const [lastUndoableId, setLastUndoableId] = useState<string | null>(null);
  const [lastToast, setLastToastState] = useState<string | null>(null);
  const [toastSeq, setToastSeq] = useState<number>(0);
  const [bannerPaused, setBannerPaused] = useState<boolean>(false);
  const [ready, setReady] = useState<boolean>(false);

  const dataRef = useRef<LedgerData>(data);
  dataRef.current = data;
  const metaRef = useRef<AppMeta>(meta);
  metaRef.current = meta;
  const hydratedRef = useRef<boolean>(false);
  // Resolves once the saved ledger and settings (網址、密語) are loaded. A widget tap can open the app
  // and ask for a sync before that; it must wait, or it goes out without the 密語 and gets 401.
  const hydrationGateRef = useRef<{ promise: Promise<void>; resolve: () => void } | null>(null);
  if (!hydrationGateRef.current) {
    let resolve: () => void = () => undefined;
    const promise = new Promise<void>((r) => {
      resolve = r;
    });
    hydrationGateRef.current = { promise, resolve };
  }
  const inFlightPushCountRef = useRef<number>(0);
  const localMutationSeqRef = useRef<number>(0);
  const pendingPushRef = useRef<boolean>(false);
  const pushGenRef = useRef<number>(0);
  const pushChainRef = useRef<Promise<void>>(Promise.resolve());
  const pushFailStreakRef = useRef<number>(0);
  const linkedRef = useRef<boolean>(false);
  /** Cloud version already merged into this phone, and the Taipei day of that download. */
  const cloudSeenRef = useRef<{ version: string; day: string } | null>(null);
  const [dayKey, setDayKey] = useState<string>(() => taipeiDate(new Date()));
  const purgedRef = useRef<{ tx: string[]; ev: string[] }>({ tx: [], ev: [] });

  const savePurged = useCallback((next: { tx: string[]; ev: string[] }) => {
    purgedRef.current = next;
    AsyncStorage.setItem(PURGED_KEY, JSON.stringify(next)).catch(() => undefined);
  }, []);

  /** Drop cloud copies of what this phone deleted for good, so a merge cannot bring them back. */
  const withoutPurged = useCallback((cloud: LedgerData): LedgerData => {
    const { tx, ev } = purgedRef.current;
    if (tx.length === 0 && ev.length === 0) return cloud;
    const txSet = new Set(tx);
    const evSet = new Set(ev);
    return {
      ...cloud,
      transactions: cloud.transactions.filter((t) => !txSet.has(t.id)),
      // An event left behind by a purged transaction would make the sanitizer rebuild that transaction.
      events: cloud.events.filter((e) => !evSet.has(e.id) && !(e.transactionId && txSet.has(e.transactionId))),
    };
  }, []);

  const markLinked = useCallback(() => {
    if (linkedRef.current) return;
    linkedRef.current = true;
    AsyncStorage.setItem(CLOUD_LINKED_KEY, '1').catch(() => undefined);
  }, []);

  const setLastToast = useCallback((msg: string | null) => {
    setLastToastState(msg);
    if (msg) setToastSeq((n) => n + 1);
  }, []);

  const markPendingPush = useCallback((pending: boolean) => {
    if (pendingPushRef.current === pending) return;
    pendingPushRef.current = pending;
    AsyncStorage.setItem(PENDING_PUSH_KEY, pending ? '1' : '0').catch(() => undefined);
  }, []);

  /** One PUT to /api/state; resolves true only when the Worker confirms `ok: true`. */
  const putStateToCloud = useCallback(async (payload: LedgerData, replace: boolean, ifVersion?: string): Promise<boolean> => {
    const baseUrl = metaRef.current.workerUrl.replace(/\/+$/, '');
    if (!baseUrl || !linkedRef.current) return false;
    try {
      const res = await fetchWithTimeout(`${baseUrl}/api/state`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          ...(metaRef.current.ingestToken ? { 'X-Ingest-Token': metaRef.current.ingestToken } : {}),
        },
        // ifVersion: refuse the full overwrite if a shortcut wrote to the cloud after we read it.
        body: JSON.stringify(replace ? { data: payload, replace: true, ifVersion } : { data: payload }),
      });
      if (!res.ok) return false;
      const json = (await res.json()) as { ok?: boolean };
      return json.ok === true;
    } catch {
      return false;
    }
  }, []);

  /**
   * Uploads are queued one after another so an older snapshot can never land after a newer one.
   * A failed upload leaves the pending flag set; the next cloud sync retries it.
   */
  const pushStateToCloudSilent = useCallback(
    (payload: LedgerData, replace = false, ifVersion?: string): Promise<boolean> => {
      const gen = ++pushGenRef.current;
      markPendingPush(true);
      inFlightPushCountRef.current += 1;
      const run = pushChainRef.current.then(async () => {
        const ok = await putStateToCloud(payload, replace, ifVersion);
        if (ok) {
          pushFailStreakRef.current = 0;
          // The cloud copy (which the widget reads) is now current: redraw the widgets right away.
          reloadWidgets();
          // A newer upload is still queued: it will clear the flag when it lands.
          if (gen === pushGenRef.current) markPendingPush(false);
        } else {
          pushFailStreakRef.current += 1;
          if (pushFailStreakRef.current === PUSH_FAIL_NOTICE_AFTER) {
            setLastToast('⚠️ 有修改還沒上傳到雲端，連上後會自動補傳');
          }
        }
        return ok;
      });
      pushChainRef.current = run.then(
        () => undefined,
        () => undefined,
      );
      return run.finally(() => {
        inFlightPushCountRef.current = Math.max(0, inFlightPushCountRef.current - 1);
      });
    },
    [markPendingPush, putStateToCloud, setLastToast],
  );

  const pullAndMergeFromCloud = useCallback(
    async (silent = false) => {
      try {
        if (!hydratedRef.current) await hydrationGateRef.current?.promise;
        if (silent && inFlightPushCountRef.current > 0) return;
        const baseUrl = metaRef.current.workerUrl.replace(/\/+$/, '');
        if (!baseUrl) return;
        const seqBeforeFetch = localMutationSeqRef.current;
        // Background checks ask "anything newer?" first. The first one each day always downloads, because
        // that request is what makes the Worker post the day's automatic subscriptions.
        const seen = cloudSeenRef.current;
        const today = taipeiDate(new Date());
        const since =
          silent && !pendingPushRef.current && seen?.day === today ? `?since=${encodeURIComponent(seen.version)}` : '';
        const res = await fetchWithTimeout(`${baseUrl}/api/state${since}`, {
          headers: metaRef.current.ingestToken ? { 'X-Ingest-Token': metaRef.current.ingestToken } : {},
        });
        if (!res.ok) throw new CloudSyncError(res.status === 401 ? 'auth' : 'http', res.status);
        const json = (await res.json()) as {
          ok?: boolean;
          data?: LedgerData;
          version?: string;
          unchanged?: boolean;
        };
        if (json.ok && json.unchanged) return;
        // If user edited/deleted anything locally while GET was in flight, discard stale GET snapshot
        if (silent && (localMutationSeqRef.current !== seqBeforeFetch || inFlightPushCountRef.current > 0)) {
          return;
        }
        if (!json.ok || !json.data) throw new CloudSyncError('bad');
        // The widget reads the same cloud copy: redraw it now that the app has confirmed it is reachable.
        reloadWidgets();
        {
          const { merged, newlySyncedTxs } = mergeLedgerData(dataRef.current, withoutPurged(json.data), {
            adoptCloud: !linkedRef.current,
          });
          markLinked();
          cloudSeenRef.current = json.version ? { version: json.version, day: today } : null;
          const mergedJson = JSON.stringify(merged);
          const currentJson = JSON.stringify(dataRef.current);
          if (mergedJson !== currentJson) {
            dataRef.current = merged;
            setData(merged);
            AsyncStorage.setItem(STORAGE_KEY, mergedJson).catch(() => undefined);
          }
          if (pendingPushRef.current) {
            // An earlier upload never got confirmed, so the cloud copy is behind this phone.
            // `merged` already holds everything the cloud had plus the local edits; make it the cloud copy.
            const purgedAtPush = purgedRef.current;
            const ok = await pushStateToCloudSilent(merged, true, json.version);
            if (ok && purgedRef.current === purgedAtPush) savePurged({ tx: [], ev: [] });
            if (!silent) {
              setLastToast(
                ok ? '☁️ 已把本機修改補傳到 Cloudflare D1' : '⚠️ 有修改還沒上傳到雲端，連上後會自動補傳',
              );
            }
            return;
          }
          if (newlySyncedTxs.length > 0) {
            pushStateToCloudSilent(merged);
          }
          if (!silent) {
            setLastToast(
              newlySyncedTxs.length > 0
                ? `☁️ 已同步 ${newlySyncedTxs.length} 筆捷徑新入帳`
                : '☁️ 已與 Cloudflare D1 同步最新帳務',
            );
          } else if (newlySyncedTxs.length > 0) {
            const latest = newlySyncedTxs[newlySyncedTxs.length - 1];
            const label = latest.merchant ?? latest.category ?? '消費';
            setLastToast(`☁️ 已自動同步捷徑入帳：${label} $${Math.round(latest.amount)}`);
          }
        }
      } catch (err) {
        if (!silent) {
          setLastToast(cloudFailureMessage(err));
        }
      }
    },
    [markLinked, pushStateToCloudSilent, savePurged, setLastToast, withoutPurged],
  );

  useEffect(() => {
    if (!lastToast || bannerPaused) return;
    const isErrorToast = lastToast.startsWith('⚠️');
    const duration = isErrorToast ? 8000 : 4500;
    const timer = setTimeout(() => {
      setLastToastState(null);
    }, duration);
    return () => clearTimeout(timer);
  }, [lastToast, toastSeq, bannerPaused]);

  useEffect(() => {
    if (!lastUndoableId || bannerPaused) return;
    const timer = setTimeout(() => {
      setLastUndoableId(null);
    }, 4500);
    return () => clearTimeout(timer);
  }, [lastUndoableId, toastSeq, bannerPaused]);

  useEffect(() => {
    (async () => {
      try {
        const [savedData, savedMeta, savedPending, savedPurged, savedLinked] = await Promise.all([
          AsyncStorage.getItem(STORAGE_KEY),
          AsyncStorage.getItem(META_KEY),
          AsyncStorage.getItem(PENDING_PUSH_KEY),
          AsyncStorage.getItem(PURGED_KEY),
          AsyncStorage.getItem(CLOUD_LINKED_KEY),
        ]);
        // Phones that already had a ledger before this flag existed have been syncing all along.
        linkedRef.current = savedLinked === '1' || (savedLinked === null && savedData !== null);
        AsyncStorage.setItem(CLOUD_LINKED_KEY, linkedRef.current ? '1' : '0').catch(() => undefined);
        if (savedPurged) {
          try {
            const parsedPurged = JSON.parse(savedPurged) as { tx?: string[]; ev?: string[] };
            purgedRef.current = { tx: parsedPurged.tx ?? [], ev: parsedPurged.ev ?? [] };
          } catch {
            // Ignore a corrupt tombstone list
          }
        }
        // Only a real saved ledger may be pushed back; never the in-memory starter ledger.
        if (savedData && (savedPending === '1' || savedPending === null)) {
          markPendingPush(true);
        }
        if (savedMeta) {
          const parsedMeta = JSON.parse(savedMeta) as Partial<AppMeta>;
          const nextMeta = { ...metaRef.current, ...parsedMeta };
          // 以前存過空的網址時，仍用預設網址。
          if (!nextMeta.assistantUrl) nextMeta.assistantUrl = DEFAULT_ASSISTANT_URL;
          // Set the ref right away (not inside the state updater, which React may run later),
          // so the sync that starts below already sends the saved 密語.
          metaRef.current = nextMeta;
          setMeta(nextMeta);
        }
        if (savedData) {
          const parsed = sanitizeLedgerData(JSON.parse(savedData) as LedgerData);
          const nextData = {
            ...parsed,
            debts: Array.isArray(parsed.debts) ? parsed.debts : [],
          };
          dataRef.current = nextData;
          setData(nextData);
        }
      } catch {
        // Keep initial state on storage read failure
      } finally {
        hydratedRef.current = true;
        hydrationGateRef.current?.resolve();
        setReady(true);
        pullAndMergeFromCloud(true).catch(() => undefined);
      }
    })();
  }, [markPendingPush, pullAndMergeFromCloud]);

  useEffect(() => {
    const sub = AppState.addEventListener('change', (nextState) => {
      if (nextState === 'active') setDayKey(taipeiDate(new Date()));
      if (nextState === 'active' && hydratedRef.current) {
        pullAndMergeFromCloud(true).catch(() => undefined);
      }
    });
    const timer = setInterval(() => {
      if (AppState.currentState === 'active') setDayKey(taipeiDate(new Date()));
      if (AppState.currentState === 'active' && hydratedRef.current) {
        pullAndMergeFromCloud(true).catch(() => undefined);
      }
    }, 8000);
    return () => {
      sub.remove();
      clearInterval(timer);
    };
  }, [pullAndMergeFromCloud]);

  const persist = useCallback(
    (next: LedgerData, syncCloud: boolean | { syncCloud?: boolean; replaceCloud?: boolean } = true): Promise<boolean> => {
      localMutationSeqRef.current += 1;
      const sanitized = sanitizeLedgerData(next);
      const clone: LedgerData = {
        settings: { ...sanitized.settings },
        transactions: [...sanitized.transactions],
        events: [...sanitized.events],
        payees: [...sanitized.payees],
        subscriptions: [...sanitized.subscriptions],
        debts: [...(sanitized.debts ?? [])],
      };
      dataRef.current = clone;
      setData(clone);
      AsyncStorage.setItem(STORAGE_KEY, JSON.stringify(clone)).catch(() => undefined);
      const shouldSync =
        typeof syncCloud === 'boolean' ? syncCloud : syncCloud.syncCloud !== false;
      // Default to a merge upload: the Worker keeps whatever the shortcuts recorded in the cloud
      // that this phone has not pulled yet. Local edits, deletions (deletedAt), settings, payees,
      // subscriptions and debts still win, because mergeLedgerData treats the phone as authoritative.
      // A full replace would silently wipe those not-yet-synced shortcut entries.
      const shouldReplace =
        typeof syncCloud === 'object' && syncCloud.replaceCloud !== undefined
          ? Boolean(syncCloud.replaceCloud)
          : false;
      return shouldSync ? pushStateToCloudSilent(clone, shouldReplace) : Promise.resolve(true);
    },
    [pushStateToCloudSilent],
  );

  /**
   * For deletions the cloud must forget (永久刪除、清空回收桶、刪收件匣): remember the ids, save
   * locally, then pull + merge + full upload. The upload then contains everything the cloud had
   * (minus these ids) plus this phone's changes, so no shortcut entry is lost on the way.
   */
  const purgeAndSync = useCallback(
    (before: LedgerData, after: LedgerData) => {
      const keptTx = new Set(after.transactions.map((t) => t.id));
      const keptEv = new Set(after.events.map((e) => e.id));
      const goneTx = before.transactions.filter((t) => !keptTx.has(t.id)).map((t) => t.id);
      const goneEv = before.events.filter((e) => !keptEv.has(e.id)).map((e) => e.id);
      savePurged({
        tx: Array.from(new Set([...purgedRef.current.tx, ...goneTx])),
        ev: Array.from(new Set([...purgedRef.current.ev, ...goneEv])),
      });
      persist(after, { syncCloud: false });
      // An upload already on its way does not contain this deletion, so it must not clear the flag.
      pushGenRef.current += 1;
      markPendingPush(true);
      pullAndMergeFromCloud(true).catch(() => undefined);
    },
    [markPendingPush, persist, pullAndMergeFromCloud, savePurged],
  );

  // 回收桶只保留 7 天：開 App 和換日時清掉過期的。
  useEffect(() => {
    if (!ready) return;
    const before = dataRef.current;
    const ledger = new MemoryLedger(before);
    if (ledger.purgeExpiredTrash(new Date().toISOString()) > 0) purgeAndSync(before, ledger.data);
  }, [ready, dayKey, purgeAndSync]);

  const triggerHaptic = useCallback((type: 'success' | 'warning' | 'light' = 'light') => {
    try {
      if (type === 'success') Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      else if (type === 'warning') Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning);
      else Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    } catch {
      // Ignore on web
    }
  }, []);

  const summary = useMemo(
    () => buildSummary(data.settings, data.transactions, data.subscriptions, new Date().toISOString()),
    // dayKey: 「今天」的數字過了午夜就要重算，就算帳本沒變。
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [data, dayKey],
  );

  const lastUndoableTx = useMemo(
    () => (lastUndoableId ? data.transactions.find((t) => t.id === lastUndoableId && !t.deletedAt) ?? null : null),
    [data.transactions, lastUndoableId],
  );

  const ingestShortcut = useCallback(
    (source: EventSource | null, raw: RawInput, customTime?: string): IngestResult => {
      const data = dataRef.current;
      const now = customTime ?? new Date().toISOString();
      const ledger = new MemoryLedger(data);
      const res = ledger.ingest(source, raw, now);
      persist(ledger.data);
      if (res.transaction) setLastUndoableId(res.transaction.id);
      setLastToast(res.message);
      triggerHaptic(res.status === 'discarded_otp' ? 'warning' : 'success');
      return res;
    },
    [persist, triggerHaptic],
  );

  const addQuickExpense = useCallback(
    (
      amount: number,
      method: Exclude<PayMethod, 'atm' | 'other'>,
      category: string,
      merchant?: string,
      note?: string,
    ) => {
      const data = dataRef.current;
      if (!Number.isFinite(amount) || amount <= 0) return;
      const now = new Date().toISOString();
      const ledger = new MemoryLedger(data);
      const tx = createManualExpense({
        id: uuid(),
        amount,
        method,
        category,
        merchant: merchant?.trim() || category,
        note: note?.trim() || null,
        occurredAt: now,
        now,
      });
      // 轉帳／跨行手續費 is always taken from the bank account, even when entered with the cash button.
      if (tx.accountId === 'cash' && /手續費/.test(`${category} ${merchant ?? ''}`)) {
        tx.accountId = 'bank';
        tx.method = 'other';
        tx.frontendSlot = null;
        tx.isLocked = true;
      }
      ledger.upsert(tx);
      persist(ledger.data);
      setLastUndoableId(tx.id);
      setLastToast(`✅ 已記 ${tx.merchant} $${tx.amount}`);
      triggerHaptic('success');
    },
    [persist, triggerHaptic],
  );

  const addIncome = useCallback(
    (amount: number, accountId: AccountId, note: string) => {
      const data = dataRef.current;
      if (!Number.isFinite(amount) || amount <= 0) return;
      const now = new Date().toISOString();
      const ledger = new MemoryLedger(data);
      const tx = createIncome(uuid(), amount, accountId, note.trim() || '收入入帳', now);
      tx.merchant = note.trim() || '收入入帳';
      ledger.upsert(tx);
      persist(ledger.data);
      setLastUndoableId(tx.id);
      setLastToast(`💰 已入帳 ${tx.merchant} +$${tx.amount}`);
      triggerHaptic('success');
    },
    [persist, triggerHaptic],
  );

  const addAtmTransfer = useCallback(
    (direction: 'withdraw' | 'deposit', amount: number, fee: number) => {
      const data = dataRef.current;
      if (!Number.isFinite(amount) || amount <= 0) return;
      const now = new Date().toISOString();
      const ledger = new MemoryLedger(data);
      const created = createAtm({ transfer: uuid(), fee: uuid() }, direction, amount, fee, now);
      ledger.addAtm(created, now);
      persist(ledger.data);
      setLastUndoableId(created[0].id);
      setLastToast(
        direction === 'withdraw'
          ? `🏧 ATM 提款 $${amount}（玉山 -$${amount + fee} / 現金 +$${amount}，不計入花費）`
          : `🏧 ATM 存款 $${amount}（現金 -$${amount} / 玉山 +$${amount}）`,
      );
      triggerHaptic('success');
    },
    [persist, triggerHaptic],
  );

  const reconcileAccount = useCallback(
    (accountId: AccountId, actual: number, affectsBudget: boolean) => {
      const data = dataRef.current;
      if (!Number.isFinite(actual) || actual < 0) return;
      const now = new Date().toISOString();
      const ledger = new MemoryLedger(data);
      const adj = ledger.reconcile(accountId, actual, affectsBudget, now);
      persist(ledger.data);
      if (adj) {
        setLastUndoableId(adj.id);
        setLastToast(
          `⚖️ 魔術平帳完成：${accountId === 'bank' ? '玉山銀行' : '現金'}已對齊為 $${actual}（差額 ${
            adj.amount >= 0 ? '+' : ''
          }$${adj.amount}）`,
        );
      } else {
        setLastToast('✨ 餘額完全一致，無需調整！');
      }
      triggerHaptic('success');
    },
    [persist, triggerHaptic],
  );

  const splitMergedTx = useCallback(
    (id: string) => {
      const data = dataRef.current;
      const now = new Date().toISOString();
      const ledger = new MemoryLedger(data);
      if (ledger.split(id, now)) {
        persist(ledger.data);
        setLastToast('✂️ 已拆分為兩筆獨立交易（且雙邊已上鎖，不會再被合併）');
        triggerHaptic('warning');
      }
    },
    [persist, triggerHaptic],
  );

  const toggleAdvanceTx = useCallback(
    (id: string) => {
      const data = dataRef.current;
      const ledger = new MemoryLedger(data);
      const target = ledger.data.transactions.find((t) => t.id === id);
      if (!target) return;
      ledger.update(id, { isAdvance: !target.isAdvance });
      persist(ledger.data);
      setLastToast(!target.isAdvance ? '🤝 已標記為「代墊款（待收款）」，不計入花費' : '↩️ 已恢復計入一般花費');
      triggerHaptic('light');
    },
    [persist, triggerHaptic],
  );

  const updateTxCategory = useCallback(
    (id: string, category: string) => {
      const data = dataRef.current;
      const ledger = new MemoryLedger(data);
      const target = ledger.data.transactions.find((t) => t.id === id);
      if (!target) return;
      ledger.update(id, { category });
      persist(ledger.data);
      triggerHaptic('light');
    },
    [persist, triggerHaptic],
  );

  const softDeleteTx = useCallback(
    (id: string) => {
      const data = dataRef.current;
      const now = new Date().toISOString();
      const ledger = new MemoryLedger(data);
      const reopened = ledger.debts.some((d) => d.settlements.some((s) => s.linkedTxId === id && !s.voidedAt));
      const removed = ledger.remove(id, now);
      persist(ledger.data);
      if (lastUndoableId === id) setLastUndoableId(null);
      if (removed) {
        setLastToast(`🗑️ 已撤銷「${removed.merchant ?? removed.category ?? '交易'} $${removed.amount}」${reopened ? '，欠款已恢復' : ''}（保留於 7 天回收桶）`);
      }
      triggerHaptic('warning');
    },
    [lastUndoableId, persist, triggerHaptic],
  );

  const restoreTx = useCallback(
    (id: string) => {
      const data = dataRef.current;
      const ledger = new MemoryLedger(data);
      const restored = ledger.restore(id);
      persist(ledger.data);
      if (restored) {
        setLastToast(`♻️ 已從回收桶還原「${restored.merchant ?? restored.category ?? '交易'} $${restored.amount}」`);
      }
      triggerHaptic('success');
    },
    [persist, triggerHaptic],
  );

  const hardDeleteTx = useCallback(
    (id: string) => {
      const data = dataRef.current;
      const ledger = new MemoryLedger(data);
      const removed = ledger.hardDelete(id);
      if (!removed) return;
      if (lastUndoableId === id) setLastUndoableId(null);
      purgeAndSync(data, ledger.data);
      setLastToast(`🗑️ 已永久刪除「${removed.merchant ?? removed.category ?? '交易'} $${removed.amount}」`);
      triggerHaptic('warning');
    },
    [lastUndoableId, persist, purgeAndSync, setLastToast, triggerHaptic],
  );

  const emptyTrash = useCallback(() => {
    const data = dataRef.current;
    const ledger = new MemoryLedger(data);
    const count = ledger.emptyTrash();
    if (count <= 0) return;
    if (lastUndoableId && !ledger.data.transactions.some((t) => t.id === lastUndoableId)) {
      setLastUndoableId(null);
    }
    purgeAndSync(data, ledger.data);
    setLastToast(`🗑️ 已一鍵清空回收桶（永久刪除 ${count} 筆紀錄）`);
    triggerHaptic('warning');
  }, [lastUndoableId, persist, purgeAndSync, setLastToast, triggerHaptic]);

  const runScold = useCallback(
    (item: string, price: number, mode: ScoldMode): ScoldResult => {
      return scold(item, price, mode, data.settings, data.transactions, data.subscriptions, new Date().toISOString());
    },
    [data],
  );

  const recordResistedImpulse = useCallback(
    (item: string, price: number) => {
      const data = dataRef.current;
      if (!Number.isFinite(price) || price <= 0) return;
      const next: LedgerData = {
        ...data,
        settings: {
          ...data.settings,
          resistedImpulseTotal: data.settings.resistedImpulseTotal + price,
        },
      };
      persist(next);
      setLastToast(`😤 太強了！忍住沒買「${item || '衝動商品'}」，榮譽榜累積省下 $${next.settings.resistedImpulseTotal}！`);
      triggerHaptic('success');
    },
    [persist, triggerHaptic],
  );

  const settleEveningPiggy = useCallback(() => {
    const data = dataRef.current;
    const today = taipeiDate(new Date());
    if (data.settings.lastSettledDate === today) {
      setLastToast('🌙 今天已經結算過囉！明天再來累積省錢小金庫');
      return;
    }
    const savedToday = Math.max(0, Math.floor(summary.safe.todayLeft));
    if (savedToday <= 0) {
      setLastToast('🌙 今天安全額度已用完，明天繼續加油！');
      return;
    }
    const next: LedgerData = {
      ...data,
      settings: {
        ...data.settings,
        piggyBankSaved: data.settings.piggyBankSaved + savedToday,
        lastSettledDate: today,
      },
    };
    persist(next);
    setLastToast(`🎉 今日結算完成！成功把沒花完的 $${savedToday} 存入「🐷 省錢成就小金庫」！`);
    triggerHaptic('success');
  }, [persist, summary.safe.todayLeft, triggerHaptic]);

  const addSubscription = useCallback(
    (name: string, amount: number, billingDay: number, autoPost: boolean) => {
      const data = dataRef.current;
      if (!name.trim() || amount <= 0) return;
      const cleanDay = Math.min(31, Math.max(1, Math.round(billingDay)));
      const today = taipeiDate(new Date());
      const ym = today.slice(0, 7);
      const [y, m] = ym.split('-').map(Number);
      const dueThisMonth = clampedDate(y, m, cleanDay);
      // If this month's billing day has already passed (e.g. setting day 5 on the 31st),
      // mark current month as already passed so it won't retroactively deduct for this month!
      const initialLastChargedMonth = dueThisMonth <= today ? ym : null;

      const sub: Subscription = {
        id: uuid(),
        name: name.trim(),
        amount,
        billingDay: cleanDay,
        accountId: 'bank',
        isActive: true,
        autoPost,
        lastChargedMonth: initialLastChargedMonth,
      };
      persist({ ...data, subscriptions: [...data.subscriptions, sub] });
      setLastToast(`👻 已新增固定扣款預留：每月 ${sub.billingDay} 號 ${sub.name} $${sub.amount}`);
      triggerHaptic('success');
    },
    [persist, triggerHaptic],
  );

  const toggleSubscription = useCallback(
    (id: string) => {
      const data = dataRef.current;
      persist(
        {
          ...data,
          subscriptions: data.subscriptions.map((s) => (s.id === id ? { ...s, isActive: !s.isActive } : s)),
        },
      );
      triggerHaptic('light');
    },
    [persist, triggerHaptic],
  );

  const deleteSubscription = useCallback(
    (id: string) => {
      const data = dataRef.current;
      persist(
        {
          ...data,
          subscriptions: data.subscriptions.filter((s) => s.id !== id),
        },
      );
      setLastToast('🗑️ 已刪除固定扣款預留');
      triggerHaptic('warning');
    },
    [persist, setLastToast, triggerHaptic],
  );

  const addPayee = useCallback(
    (bankCode: string, accountSuffix: string, displayName: string, defaultCategory: string) => {
      const data = dataRef.current;
      if (!accountSuffix.trim() || !displayName.trim()) return;
      const payee: Payee = {
        id: uuid(),
        bankCode: bankCode.trim() || '808',
        accountSuffix: accountSuffix.trim(),
        displayName: displayName.trim(),
        defaultCategory: defaultCategory.trim() || '轉帳',
      };
      persist(
        {
          ...data,
          payees: [...data.payees.filter((p) => p.accountSuffix !== payee.accountSuffix), payee],
        },
      );
      setLastToast(`👤 已記住常用轉帳對象：${payee.displayName} (****${payee.accountSuffix})`);
      triggerHaptic('success');
    },
    [persist, triggerHaptic],
  );

  const deletePayee = useCallback(
    (id: string) => {
      const data = dataRef.current;
      persist({ ...data, payees: data.payees.filter((p) => p.id !== id) });
      triggerHaptic('warning');
    },
    [persist, triggerHaptic],
  );

  const addDebt = useCallback(
    (input: {
      personName: string;
      direction: DebtDirection;
      amount: number;
      title: string;
      note?: string | null;
      accountSuffix?: string | null;
      dueDate?: string | null;
      syncAccountId?: AccountId | null;
    }) => {
      const data = dataRef.current;
      if (!Number.isFinite(input.amount) || input.amount <= 0) return;
      const now = new Date().toISOString();
      const ledger = new MemoryLedger(data);
      const rec = ledger.addDebt(input, now);
      if (rec.accountSuffix) {
        const exists = ledger.data.payees.some((p) => p.accountSuffix === rec.accountSuffix);
        if (!exists) {
          ledger.data.payees.push({
            id: uuid(),
            bankCode: '808',
            accountSuffix: rec.accountSuffix,
            displayName: rec.personName,
            defaultCategory: '欠款歸還',
          });
        }
      }
      persist(ledger.data);
      const dirLabel = rec.direction === 'owed_to_me' ? `${rec.personName} 欠我` : `我欠 ${rec.personName}`;
      const acctLabel =
        input.syncAccountId === 'bank'
          ? '（已同步玉山銀行餘額，不計入個人預算）'
          : input.syncAccountId === 'cash'
          ? '（已同步現金餘額，不計入個人預算）'
          : '';
      setLastToast(`🤝 已紀錄「${dirLabel} $${rec.originalAmount}」· ${rec.title}${acctLabel}`);
      triggerHaptic('success');
    },
    [persist, setLastToast, triggerHaptic],
  );

  const settleDebt = useCallback(
    (debtId: string, amount: number, accountId: AccountId | null, note?: string | null) => {
      const data = dataRef.current;
      if (!Number.isFinite(amount) || amount <= 0) return;
      const now = new Date().toISOString();
      const ledger = new MemoryLedger(data);
      const res = ledger.settleDebt(debtId, amount, accountId, note ?? null, now);
      if (!res) return;
      persist(ledger.data);
      if (res.transaction) setLastUndoableId(res.transaction.id);
      const fullOrPart =
        res.debt.status === 'settled'
          ? '🎉 已全額結清'
          : `⏳ 已部分${res.debt.direction === 'owed_to_me' ? '收回' : '歸還'} $${res.paidAmount}（剩 $${res.debt.remainingAmount}）`;
      const acctTag =
        accountId === 'bank'
          ? '｜玉山銀行已同步'
          : accountId === 'cash'
          ? '｜現金錢包已同步'
          : '｜僅更新欠款狀態';
      setLastToast(`${fullOrPart}：${res.debt.personName} · ${res.debt.title}${acctTag}`);
      triggerHaptic('success');
    },
    [persist, setLastToast, triggerHaptic],
  );

  const netPersonDebts = useCallback(
    (personName: string) => {
      const data = dataRef.current;
      const now = new Date().toISOString();
      const ledger = new MemoryLedger(data);
      const res = ledger.netPersonDebts(personName, now);
      if (res.offsetAmount <= 0) {
        setLastToast('⚠️ 目前該對象沒有雙向可互抵的欠款');
        return;
      }
      persist(ledger.data);
      setLastToast(`⚡ 已將「${personName}」雙向欠款自動互抵 $${res.offsetAmount}（共沖銷 ${res.affectedCount} 筆）！`);
      triggerHaptic('success');
    },
    [persist, setLastToast, triggerHaptic],
  );

  const convertTxToDebtSplit = useCallback(
    (txId: string, splits: Array<{ personName: string; amount: number; accountSuffix?: string | null }>) => {
      const data = dataRef.current;
      const now = new Date().toISOString();
      const ledger = new MemoryLedger(data);
      const created = ledger.convertTxToDebtSplit(txId, splits, now);
      if (created.length === 0) return;
      persist(ledger.data);
      const totalAmt = created.reduce((sum, d) => sum + d.originalAmount, 0);
      setLastToast(
        `🧮 已轉出 ${created.length} 筆代墊欠款（共 $${totalAmt}），代墊部分已排除不吃個人預算！`,
      );
      triggerHaptic('success');
    },
    [persist, setLastToast, triggerHaptic],
  );

  const deleteDebt = useCallback(
    (debtId: string) => {
      const data = dataRef.current;
      const ledger = new MemoryLedger(data);
      if (ledger.deleteDebt(debtId)) {
        persist(ledger.data);
        setLastToast('🗑️ 已刪除該筆欠款紀錄');
        triggerHaptic('warning');
      }
    },
    [persist, setLastToast, triggerHaptic],
  );

  const updateSettings = useCallback(
    (patch: Partial<Settings>) => {
      const data = dataRef.current;
      persist({ ...data, settings: { ...data.settings, ...patch } });
      setLastToast('⚙️ 設定已儲存並即時重算安全額度');
      triggerHaptic('light');
    },
    [persist, triggerHaptic],
  );

  const updateMeta = useCallback((patch: Partial<AppMeta>) => {
    setMeta((prev) => {
      const next = { ...prev, ...patch };
      AsyncStorage.setItem(META_KEY, JSON.stringify(next)).catch(() => undefined);
      return next;
    });
  }, []);

  const syncFromCloud = useCallback(async () => {
    await pullAndMergeFromCloud(false);
    triggerHaptic('success');
  }, [pullAndMergeFromCloud, triggerHaptic]);

  const pushToCloud = useCallback(async () => {
    // Merge in what the cloud has first, so a backup never wipes shortcut entries the phone hasn't pulled.
    let payload = dataRef.current;
    let version: string | undefined;
    try {
      const baseUrl = metaRef.current.workerUrl.replace(/\/+$/, '');
      const res = await fetchWithTimeout(`${baseUrl}/api/state`, {
        headers: metaRef.current.ingestToken ? { 'X-Ingest-Token': metaRef.current.ingestToken } : {},
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = (await res.json()) as { ok?: boolean; data?: LedgerData; version?: string };
      if (!json.ok || !json.data) throw new Error('bad state');
      payload = mergeLedgerData(dataRef.current, withoutPurged(json.data), { adoptCloud: !linkedRef.current }).merged;
      version = json.version;
      markLinked();
      dataRef.current = payload;
      setData(payload);
      AsyncStorage.setItem(STORAGE_KEY, JSON.stringify(payload)).catch(() => undefined);
    } catch {
      setLastToast('⚠️ 讀不到雲端帳本，為了不蓋掉捷徑記的帳，這次先不備份');
      triggerHaptic('warning');
      return;
    }
    const purgedAtPush = purgedRef.current;
    const ok = await pushStateToCloudSilent(payload, true, version);
    if (ok && purgedRef.current === purgedAtPush) savePurged({ tx: [], ev: [] });
    if (ok) {
      setLastToast('☁️ 已將本機帳本備份至 Cloudflare D1');
      triggerHaptic('success');
    } else {
      setLastToast('⚠️ 備份到雲端失敗，連上後會自動補傳');
      triggerHaptic('warning');
    }
  }, [markLinked, pushStateToCloudSilent, savePurged, setLastToast, triggerHaptic, withoutPurged]);

  const resetDemoData = useCallback(() => {
    const fresh = createInitialDemoLedger();
    savePurged({ tx: [], ev: [] });
    cloudSeenRef.current = null;
    markLinked();
    persist(fresh, { replaceCloud: true });
    setLastUndoableId(null);
    setLastToast('🧹 已將所有帳目與設定歸零');
    triggerHaptic('warning');
  }, [markLinked, persist, savePurged, setLastToast, triggerHaptic]);


  // ───────── AI 助理待確認收件匣（第 2 期）─────────
  const [aiInbox, setAiInbox] = useState<AiInboxItem[]>([]);
  const aiBusyRef = useRef<boolean>(false);

  const assistantFetch = useCallback(async (path: string, init: RequestInit = {}): Promise<Response | null> => {
    const base = metaRef.current.assistantUrl.trim().replace(/\/+$/, '');
    const token = metaRef.current.assistantToken.trim();
    if (!base || !token) return null;
    try {
      return await fetchWithTimeout(`${base}${path}`, {
        ...init,
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, ...(init.headers ?? {}) },
      });
    } catch {
      return null;
    }
  }, []);

  const resolveAiItem = useCallback(
    async (id: string, status: 'confirmed' | 'rejected'): Promise<boolean> => {
      const res = await assistantFetch('/app/resolve', {
        method: 'POST',
        body: JSON.stringify({ id, status, txId: status === 'confirmed' ? aiTxId(id) : null }),
      });
      // 409（已被取消或處理過）也當作這筆已經不用再顯示。
      return !!res && (res.ok || res.status === 409 || res.status === 404);
    },
    [assistantFetch],
  );

  const refreshAiInbox = useCallback(async () => {
    if (aiBusyRef.current) return;
    aiBusyRef.current = true;
    try {
      const res = await assistantFetch('/app/inbox');
      if (!res || !res.ok) return;
      const json = (await res.json()) as { items?: AiInboxItem[] };
      const items = Array.isArray(json.items) ? json.items : [];
      // 自我修復：這筆的帳已經記在手機、也上傳完成，只是上次回報沒成功 → 補回報，不再顯示。
      const known = new Set(dataRef.current.transactions.map((t) => t.id));
      const shown: AiInboxItem[] = [];
      for (const it of items) {
        if (known.has(aiTxId(it.id)) && !pendingPushRef.current && inFlightPushCountRef.current === 0) {
          if (await resolveAiItem(it.id, 'confirmed')) continue;
        }
        shown.push(it);
      }
      // 對帳補的帳直接入帳；有疑慮的（前後一天已有同金額）留在待確認。
      const ledger = new MemoryLedger(dataRef.current);
      const now = new Date().toISOString();
      const booked: AiInboxItem[] = [];
      for (const it of shown) {
        if (!canAutoBook(it, ledger.data.transactions)) continue;
        ledger.upsert(buildAutoTransaction(it, now));
        booked.push(it);
      }
      if (booked.length === 0) {
        setAiInbox(shown);
        return;
      }
      const uploading = persist(ledger.data);
      const bookedIds = new Set(booked.map((i) => i.id));
      setAiInbox(shown.filter((i) => !bookedIds.has(i.id)));
      setLastToast(`✅ 對帳自動補了 ${booked.length} 筆`);
      // 沒上傳成功就先不回報；上傳完成後由上面的自我修復補回報，不會重複記帳。
      if (await uploading) for (const it of booked) await resolveAiItem(it.id, 'confirmed');
    } catch {
      // 連不上就維持原樣
    } finally {
      aiBusyRef.current = false;
    }
  }, [assistantFetch, persist, resolveAiItem, setLastToast]);

  const confirmAiItem = useCallback(
    async (id: string, edits: AiConfirmEdits): Promise<boolean> => {
      const item = aiInbox.find((i) => i.id === id);
      if (!item) return false;
      if (!Number.isFinite(edits.amount) || edits.amount <= 0) {
        setLastToast('金額不正確');
        return false;
      }
      const txId = aiTxId(id);
      let tx = dataRef.current.transactions.find((t) => t.id === txId) ?? null;
      let uploaded = true;
      if (!tx) {
        const now = new Date().toISOString();
        const ledger = new MemoryLedger(dataRef.current);
        tx = buildAiTransaction(item, edits, now);
        ledger.upsert(tx);
        uploaded = await persist(ledger.data);
      } else {
        // 上次已記在手機但沒傳成功：這次只重傳，不會再記一筆。
        uploaded = await persist(dataRef.current);
      }
      if (!uploaded) {
        setLastToast('已記在手機，但還沒上傳雲端；連上網後再按一次確認即可（不會重複記帳）');
        return false;
      }
      const reported = await resolveAiItem(id, 'confirmed');
      setLastUndoableId(tx.id);
      setLastToast(`✅ 已記 ${tx.merchant} $${tx.amount}`);
      triggerHaptic('success');
      if (reported) setAiInbox((prev) => prev.filter((i) => i.id !== id));
      else setLastToast('帳已記好，但還沒回報給助理；稍後會自動補報');
      return true;
    },
    [aiInbox, persist, resolveAiItem, setLastToast, triggerHaptic],
  );

  const rejectAiItem = useCallback(
    async (id: string): Promise<boolean> => {
      const ok = await resolveAiItem(id, 'rejected');
      if (ok) {
        setAiInbox((prev) => prev.filter((i) => i.id !== id));
        triggerHaptic('light');
      } else {
        setLastToast('沒連上助理，稍後再試');
      }
      return ok;
    },
    [resolveAiItem, setLastToast, triggerHaptic],
  );

  useEffect(() => {
    if (!meta.assistantUrl || !meta.assistantToken) {
      setAiInbox([]);
      return;
    }
    const kick = () => {
      if (hydratedRef.current) refreshAiInbox().catch(() => undefined);
    };
    const first = setTimeout(kick, 1500);
    const sub = AppState.addEventListener('change', (st) => {
      if (st === 'active') kick();
    });
    const timer = setInterval(() => {
      if (AppState.currentState === 'active') kick();
    }, 20000);
    return () => {
      clearTimeout(first);
      sub.remove();
      clearInterval(timer);
    };
  }, [meta.assistantUrl, meta.assistantToken, refreshAiInbox]);

  const deleteInboxEvent = useCallback(
    (eventId: string) => {
      const data = dataRef.current;
      const next: LedgerData = {
        ...data,
        events: data.events.filter((e) => e.id !== eventId),
      };
      purgeAndSync(data, next);
      setLastToast('🗑️ 已從收件匣移除該筆紀錄');
      triggerHaptic('light');
    },
    [persist, purgeAndSync, setLastToast, triggerHaptic],
  );

  const resolveInboxEvent = useCallback(
    (eventId: string, amount: number, merchant?: string) => {
      const data = dataRef.current;
      if (!Number.isFinite(amount) || amount <= 0) return;
      const ev = data.events.find((e) => e.id === eventId);
      const now = new Date().toISOString();
      const occurredAt = ev?.parsed.occurredAt ?? ev?.receivedAt ?? now;
      const method: Exclude<PayMethod, 'atm' | 'other'> =
        ev?.source === 'transfer_page'
          ? 'bank_transfer'
          : ev?.source === 'wallet'
          ? 'apple_pay'
          : 'debit_card';
      const defaultMerchant =
        merchant?.trim() ||
        ev?.parsed.merchant ||
        (ev?.parsed.payeeSuffix ? `轉帳給 ****${ev.parsed.payeeSuffix}` : '收件匣補記');
      const ledger = new MemoryLedger(data);
      const tx = createManualExpense({
        id: uuid(),
        amount: Math.round(amount),
        method,
        category: method === 'bank_transfer' ? '轉帳' : '其他',
        merchant: defaultMerchant,
        note: '從收件匣手動補記',
        occurredAt,
        now,
      });
      ledger.upsert(tx);
      ledger.data.events = ledger.data.events.map((e) =>
        e.id === eventId
          ? { ...e, status: 'new_tx', transactionId: tx.id, reason: `已手動補記 $${tx.amount}` }
          : e,
      );
      persist(ledger.data);
      setLastUndoableId(tx.id);
      setLastToast(`✅ 已從收件匣補記 ${tx.merchant} $${tx.amount}`);
      triggerHaptic('success');
    },
    [persist, setLastToast, triggerHaptic],
  );

  const value = useMemo<LedgerContextValue>(
    () => ({
      data,
      summary,
      meta,
      lastUndoableTx,
      lastToast,
      clearToast: () => setLastToast(null),
      clearUndo: () => setLastUndoableId(null),
      setBannerPaused,
      deleteInboxEvent,
      resolveInboxEvent,
      ingestShortcut,
      addQuickExpense,
      addIncome,
      addAtmTransfer,
      reconcileAccount,
      splitMergedTx,
      toggleAdvanceTx,
      updateTxCategory,
      softDeleteTx,
      restoreTx,
      hardDeleteTx,
      emptyTrash,
      runScold,
      recordResistedImpulse,
      settleEveningPiggy,
      addSubscription,
      toggleSubscription,
      deleteSubscription,
      addPayee,
      deletePayee,
      addDebt,
      settleDebt,
      netPersonDebts,
      convertTxToDebtSplit,
      deleteDebt,
      updateSettings,
      updateMeta,
      syncFromCloud,
      pushToCloud,
      resetDemoData,
      ready,
      aiInbox,
      refreshAiInbox,
      confirmAiItem,
      rejectAiItem,
    }),
    [
      ready,
      aiInbox,
      confirmAiItem,
      refreshAiInbox,
      rejectAiItem,
      addAtmTransfer,
      addDebt,
      addIncome,
      addPayee,
      addQuickExpense,
      addSubscription,
      convertTxToDebtSplit,
      data,
      deleteDebt,
      deletePayee,
      deleteSubscription,
      deleteInboxEvent,
      ingestShortcut,
      lastToast,
      lastUndoableTx,
      meta,
      netPersonDebts,
      pushToCloud,
      reconcileAccount,
      recordResistedImpulse,
      resetDemoData,
      resolveInboxEvent,
      restoreTx,
      hardDeleteTx,
      emptyTrash,
      runScold,
      setLastToast,
      settleDebt,
      settleEveningPiggy,
      softDeleteTx,
      splitMergedTx,
      summary,
      syncFromCloud,
      toggleAdvanceTx,
      toggleSubscription,
      updateMeta,
      updateSettings,
      updateTxCategory,
    ],
  );

  return <LedgerContext.Provider value={value}>{children}</LedgerContext.Provider>;
}

export function useLedger(): LedgerContextValue {
  const ctx = useContext(LedgerContext);
  if (!ctx) throw new Error('useLedger must be used inside LedgerProvider');
  return ctx;
}
