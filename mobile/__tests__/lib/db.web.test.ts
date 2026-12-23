import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import {
  initDb, getNewTransactions, getTransactionsByIds, getHistoryTransactions, upsertTransactions,
  deleteTransactionsByPlaidIds, updateTransactionStatus, getSplitDecision,
  insertSplitDecision, upsertSplitDecision, deleteSplitDecision,
  pruneOldTransactions, deleteAllTransactions,
  persistCombinedSplit, revertCombinedSplit,
  createVacation, getVacations, getVacation, getActiveVacation, startVacation, endVacation, deleteVacation,
  getVacationPendingTransactions, getVacationHistory, assignTransactionsToVacation,
  removeTransactionFromVacation, reconcileVacationStatuses, updateVacationDates, updateVacationGroup, resetDbForTests,
  rekeyTransaction, markTransactionsReversed, getReviewTransactions, clearReview, revertReviewedAmount,
  getMerchantBuckets, setMerchantBucket, setTransactionBucket, getSpendingRows,
  getSplitwiseInbox, upsertInboxItem, dismissInboxItem,
  getLocalExpenseState, acceptSplitwiseExpense, updateImportedExpense, deleteImportedExpense,
  updateTransactionFields, updateInboxItemFields, importedTransactionId,
  excludeTransaction, restoreTransaction, getExcludedTransactions,
  createManualTransaction,
} from '@/lib/db.web';
import { PlaidTransaction, SplitDecision, SplitwiseInboxItem } from '@/lib/types';
import { toLocalDateString } from '@/lib/date';
import { VacationConflictError, BucketLockedError } from '@/lib/vacationErrors';

// Relative calendar dates have to be built in local time, the same way
// reconcileVacationStatuses computes "today". Deriving them from
// `toISOString()` instead makes these tests fail whenever the device's date
// and the UTC date disagree — e.g. any evening in US Pacific, where "yesterday"
// via UTC comes back as today's local date and nothing looks elapsed.
function localDate(offsetDays: number): string {
  const d = new Date();
  d.setDate(d.getDate() + offsetDays);
  return toLocalDateString(d);
}

function plaidTx(id: string, over: Partial<PlaidTransaction> = {}): PlaidTransaction {
  return {
    transaction_id: id, merchant_name: 'Cafe', name: 'CAFE 123', amount: 20,
    iso_currency_code: 'USD', date: '2026-07-01', pending: false, ...over,
  };
}

function inboxItem(id: string, over: Partial<SplitwiseInboxItem> = {}): SplitwiseInboxItem {
  return {
    expense_id: id, description: 'Dinner', cost: 60, currency: 'USD',
    date: '2026-07-01', payer_name: 'Sam', my_share: 30,
    participants: [{ id: 'u2', name: 'Sam' }], group_id: null,
    state: 'pending', fetched_at: '2026-07-01T10:00:00Z', ...over,
  };
}

function decision(txId: string, over: Partial<SplitDecision> = {}): SplitDecision {
  return {
    id: `dec_${txId}`, transaction_id: txId, splitwise_expense_id: `exp_${txId}`,
    friend_ids: ['1'], friend_names: ['Ana'], amount_each: 10,
    created_at: new Date().toISOString(), ...over,
  };
}

// Seed a row through a second raw IDB connection: fake-indexeddb shares data
// across connections. No explicit version here — always opens at whatever
// version the database is already at, so this stays correct as DB_VERSION
// bumps over time instead of needing to track it.
async function seedRaw(store: string, value: object) {
  const d = await new Promise<IDBDatabase>((res, rej) => {
    const open = indexedDB.open('spliteasy');
    open.onsuccess = () => res(open.result);
    open.onerror = () => rej(open.error);
  });
  const tx = d.transaction(store, 'readwrite');
  tx.objectStore(store).put(value);
  await new Promise<void>((res, rej) => { tx.oncomplete = () => res(); tx.onabort = () => rej(tx.error); });
  d.close();
}

describe('opening the database', () => {
  beforeEach(() => {
    (globalThis as { indexedDB: IDBFactory }).indexedDB = new IDBFactory();
    resetDbForTests(); // drop the handle onto the previous factory
  });

  it('a query with no prior initDb() opens the database instead of throwing', async () => {
    // The deep-link/refresh bug: React runs effects child-first, so a route's
    // mount effect queries before the root layout's effect has opened the
    // database. This used to throw "DB not initialized — call initDb() first"
    // and leave the screen blank.
    await expect(getNewTransactions()).resolves.toEqual([]);
  });

  it('concurrent first callers share a single open', async () => {
    const spy = jest.spyOn(indexedDB, 'open');
    await Promise.all([getNewTransactions(), getVacations(), getHistoryTransactions()]);
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
  });

  it('initDb is idempotent and does not reopen an already-open database', async () => {
    await initDb();
    const spy = jest.spyOn(indexedDB, 'open');
    await initDb();
    await initDb();
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it('a failed open is retried rather than cached forever', async () => {
    const real = indexedDB.open.bind(indexedDB);
    const spy = jest.spyOn(indexedDB, 'open').mockImplementationOnce(() => {
      throw new Error('quota exceeded');
    });
    await expect(getNewTransactions()).rejects.toThrow('quota exceeded');
    spy.mockImplementation(real);
    // A transient failure must not poison every later query.
    await expect(getNewTransactions()).resolves.toEqual([]);
    spy.mockRestore();
  });

  it('opens at version 6 with the cache and queue stores', async () => {
    await initDb();
    const d = await new Promise<IDBDatabase>((res, rej) => {
      const open = indexedDB.open('spliteasy');
      open.onsuccess = () => res(open.result);
      open.onerror = () => rej(open.error);
    });
    expect(d.version).toBe(6);
    expect(d.objectStoreNames.contains('splitwise_friends')).toBe(true);
    expect(d.objectStoreNames.contains('splitwise_groups')).toBe(true);
    expect(d.objectStoreNames.contains('pending_ops')).toBe(true);
    d.close();
  });
});

describe('db.web (IndexedDB)', () => {
  beforeEach(async () => {
    (globalThis as { indexedDB: IDBFactory }).indexedDB = new IDBFactory(); // fresh DB per test
    resetDbForTests(); // drop the handle onto the previous factory
    await initDb();
  });

  it('upserts and reads new transactions sorted by date desc', async () => {
    await upsertTransactions([
      plaidTx('t1', { date: '2026-07-01' }),
      plaidTx('t2', { date: '2026-07-03' }),
    ]);
    const rows = await getNewTransactions();
    expect(rows.map((r) => r.id)).toEqual(['t2', 't1']);
    expect(rows[0]).toMatchObject({ status: 'new', pending: false, currency: 'USD' });
  });

  it('falls back to name and USD when merchant/currency missing', async () => {
    await upsertTransactions([plaidTx('t1', { merchant_name: null, iso_currency_code: null })]);
    const [row] = await getNewTransactions();
    expect(row.merchant_name).toBe('CAFE 123');
    expect(row.currency).toBe('USD');
  });

  it('does not overwrite non-new transactions on re-upsert', async () => {
    await upsertTransactions([plaidTx('t1', { amount: 20 })]);
    await updateTransactionStatus('t1', 'split');
    await upsertTransactions([plaidTx('t1', { amount: 99 })]);
    const history = await getHistoryTransactions();
    expect(history[0].amount).toBe(20);
    expect(await getNewTransactions()).toHaveLength(0);
  });

  it('updates fields of still-new transactions on re-upsert', async () => {
    await upsertTransactions([plaidTx('t1', { amount: 20, pending: true })]);
    await upsertTransactions([plaidTx('t1', { amount: 25, pending: false })]);
    const [row] = await getNewTransactions();
    expect(row.amount).toBe(25);
    expect(row.pending).toBe(false);
  });

  test('updateTransactionFields writes the value and records the lock', async () => {
    await upsertTransactions([plaidTx('p1', { merchant_name: 'RAW', amount: 20 })]);

    await updateTransactionFields('p1', { merchant_name: 'My Cafe' });

    const [row] = await getNewTransactions();
    expect(row.merchant_name).toBe('My Cafe');
    expect(row.edited_fields).toEqual(['merchant_name']);
  });

  test('updateTransactionFields unions locks across successive edits', async () => {
    await upsertTransactions([plaidTx('p1')]);
    await updateTransactionFields('p1', { merchant_name: 'My Cafe' });
    await updateTransactionFields('p1', { amount: 33 });

    const [row] = await getNewTransactions();
    expect(row.edited_fields).toEqual(['amount', 'merchant_name']);
    expect(row.amount).toBe(33);
  });

  test('updateTransactionFields refuses to touch a row that is not new', async () => {
    await upsertTransactions([plaidTx('p1', { merchant_name: 'RAW' })]);
    await updateTransactionStatus('p1', 'split');

    await updateTransactionFields('p1', { merchant_name: 'My Cafe' });

    const rows = await getHistoryTransactions();
    expect(rows[0].merchant_name).toBe('RAW');
  });

  test('upsertTransactions does not overwrite a locked field but still updates siblings', async () => {
    await upsertTransactions([plaidTx('p1', { merchant_name: 'RAW NAME', amount: 20, date: '2026-07-01' })]);
    await updateTransactionFields('p1', { merchant_name: 'My Cafe' });

    await upsertTransactions([plaidTx('p1', { merchant_name: 'RAW NAME 2', amount: 25, date: '2026-07-02' })]);

    const [row] = await getNewTransactions();
    expect(row.merchant_name).toBe('My Cafe');  // locked, preserved
    expect(row.amount).toBe(25);                // unlocked, updated
    expect(row.date).toBe('2026-07-02');        // unlocked, updated
  });

  test('rekeyTransaction preserves a locked field while moving to the posted id', async () => {
    await upsertTransactions([plaidTx('pend1', { pending: true, amount: 20 })]);
    await updateTransactionFields('pend1', { merchant_name: 'My Cafe' });

    const result = await rekeyTransaction('pend1', {
      transaction_id: 'posted1', merchant_name: 'RAW NAME', name: 'RAW',
      amount: 22, iso_currency_code: 'USD', date: '2026-07-03',
      pending: false, pending_transaction_id: 'pend1',
    });

    expect(result).toBe('changed');
    const [row] = await getNewTransactions();
    expect(row.id).toBe('posted1');
    expect(row.merchant_name).toBe('My Cafe');
    expect(row.amount).toBe(22);
  });

  test('excluded rows leave the transactions tab, history and spending', async () => {
    // excludeTransaction is scoped to status='new' (docs/superpowers/specs/
    // 2026-09-04-transaction-editing-design.md: "flip status between 'new'
    // and 'excluded'"); a 'split'/'skipped' row already has its own delete
    // flow and is out of scope. p2 stays untouched here to prove exclude only
    // ever removes the row it targets.
    //
    // Because a 'new' row was never selected by getHistoryTransactions/
    // getSpendingRows (both require status IN ('split','skipped')) either
    // before or after excludeTransaction runs, no single test can show a
    // "was visible there, now isn't" transition under this status='new'-only
    // scope. The two assertions below are a regression guard against someone
    // later adding 'excluded' to those IN(...) filters, not proof that
    // exclusion removes something from those views — they'd pass unchanged
    // even if excludeTransaction were a no-op.
    await initDb();
    await upsertTransactions([plaidTx('p1'), plaidTx('p2')]);

    await excludeTransaction('p1');

    const remaining = await getNewTransactions();
    expect(remaining).toHaveLength(1);
    expect(remaining[0].id).toBe('p2');
    expect(await getHistoryTransactions()).toEqual([]);
    expect(await getSpendingRows()).toEqual([]);
  });

  test('an excluded row is listed by getExcludedTransactions and can be restored', async () => {
    await initDb();
    await upsertTransactions([plaidTx('p1', { merchant_name: 'Cafe' })]);
    await excludeTransaction('p1');

    const excluded = await getExcludedTransactions();
    expect(excluded).toHaveLength(1);
    expect(excluded[0].merchant_name).toBe('Cafe');

    await restoreTransaction('p1');
    expect(await getExcludedTransactions()).toEqual([]);
    expect(await getNewTransactions()).toHaveLength(1);
  });

  test('a plaid re-sync cannot resurrect an excluded row', async () => {
    await initDb();
    await upsertTransactions([plaidTx('p1', { amount: 20 })]);
    await excludeTransaction('p1');

    await upsertTransactions([plaidTx('p1', { amount: 25 })]);

    expect(await getNewTransactions()).toEqual([]);
    expect(await getExcludedTransactions()).toHaveLength(1);
  });

  test('an edited row keeps its locks across exclude and restore', async () => {
    await initDb();
    await upsertTransactions([plaidTx('p1', { merchant_name: 'RAW' })]);
    await updateTransactionFields('p1', { merchant_name: 'My Cafe' });
    await excludeTransaction('p1');
    await restoreTransaction('p1');

    const [row] = await getNewTransactions();
    expect(row.merchant_name).toBe('My Cafe');
    expect(row.edited_fields).toEqual(['merchant_name']);
  });

  it('web history reports source plaid for rows written before the inbox shipped', async () => {
    await upsertTransactions([{
      transaction_id: 'tx1', merchant_name: 'Cafe', name: 'Cafe', amount: 20,
      iso_currency_code: 'USD', date: '2026-08-20', pending: false,
    }]);
    await updateTransactionStatus('tx1', 'skipped');
    const [row] = await getHistoryTransactions();
    expect(row.source).toBe('plaid');
  });

  it('joins split decisions into history rows', async () => {
    await upsertTransactions([plaidTx('t1'), plaidTx('t2')]);
    await updateTransactionStatus('t1', 'split');
    await updateTransactionStatus('t2', 'skipped');
    await insertSplitDecision(decision('t1', { friend_names: ['Ana', 'Bo'], amount_each: 6.67 }));
    const history = await getHistoryTransactions();
    const t1 = history.find((h) => h.id === 't1')!;
    const t2 = history.find((h) => h.id === 't2')!;
    expect(t1.split).toEqual({ friend_names: ['Ana', 'Bo'], amount_each: 6.67 });
    expect(t2.split).toBeUndefined();
  });

  it('round-trips split decisions and upserts by transaction_id', async () => {
    await insertSplitDecision(decision('t1'));
    await upsertSplitDecision(decision('t1', { amount_each: 5, splitwise_expense_id: 'exp2' }));
    const d = await getSplitDecision('t1');
    expect(d).toMatchObject({ amount_each: 5, splitwise_expense_id: 'exp2', friend_ids: ['1'] });
    await deleteSplitDecision('t1');
    expect(await getSplitDecision('t1')).toBeNull();
  });

  it('deleteSplitDecision clears the amount lock but keeps a merchant_name lock (Important 3)', async () => {
    await upsertTransactions([plaidTx('t1', { amount: 20 })]);
    await updateTransactionFields('t1', { amount: 20, merchant_name: 'My Cafe' });
    await updateTransactionStatus('t1', 'split');
    await insertSplitDecision(decision('t1'));

    await deleteSplitDecision('t1');

    const [row] = await getTransactionsByIds(['t1']);
    expect(row.edited_fields).toEqual(['merchant_name']);
  });

  it('cascades decision deletes when transactions are deleted', async () => {
    await upsertTransactions([plaidTx('t1')]);
    await insertSplitDecision(decision('t1'));
    await deleteTransactionsByPlaidIds(['t1']);
    expect(await getSplitDecision('t1')).toBeNull();
    expect(await getNewTransactions()).toHaveLength(0);
  });

  it('deleteAllTransactions deletes Plaid rows, including legacy rows with no source field at all', async () => {
    // plaidTx() never sets `source` — matching a real row written before the
    // inbox shipped, which readers must treat as Plaid-origin.
    await upsertTransactions([plaidTx('t1')]);
    await insertSplitDecision(decision('t1'));
    await deleteAllTransactions();
    expect(await getNewTransactions()).toHaveLength(0);
    expect(await getSplitDecision('t1')).toBeNull();
  });

  test('createManualTransaction lands as a normal new row', async () => {
    await initDb();
    const id = await createManualTransaction({
      merchant_name: 'Taco stand', amount: 12.5, date: '2026-07-04',
    });

    expect(id).toMatch(/^mn_/);
    const [row] = await getNewTransactions();
    expect(row.id).toBe(id);
    expect(row.merchant_name).toBe('Taco stand');
    expect(row.amount).toBe(12.5);
    expect(row.currency).toBe('USD');
    expect(row.status).toBe('new');
    expect(row.source).toBe('manual');
    expect(row.pending).toBe(false);
  });

  test('deleteAllTransactions spares manual and splitwise rows', async () => {
    await initDb();
    await upsertTransactions([plaidTx('p1')]);
    const manualId = await createManualTransaction({
      merchant_name: 'Cash lunch', amount: 9, date: '2026-07-04',
    });
    await upsertInboxItem(inboxItem('e1'));
    const [item] = await getSplitwiseInbox();
    await acceptSplitwiseExpense(item, 'food', null);

    await deleteAllTransactions();

    const remaining = await getNewTransactions();
    expect(remaining.map((r) => r.id)).toEqual([manualId]);
    const history = await getHistoryTransactions();
    expect(history.map((h) => h.id)).toEqual([importedTransactionId('e1')]);
  });

  test('deleteAllTransactions still clears legacy rows with an explicit null source', async () => {
    await initDb();
    // Distinct from the "no source field at all" case above: this covers a
    // row that explicitly stores `source: null` rather than omitting the key,
    // exercising IndexedDB's `== null` arm from the other side.
    await seedRaw('transactions', {
      id: 'legacy', merchant_name: 'Old cash', amount: 3, currency: 'USD',
      date: '2026-07-04', status: 'new', pending: false,
      created_at: new Date().toISOString(), source: null,
    });
    await deleteAllTransactions();
    expect(await getNewTransactions()).toEqual([]);
  });

  it('prunes transactions older than 6 months', async () => {
    await upsertTransactions([plaidTx('t1')]);
    await pruneOldTransactions();
    expect(await getNewTransactions()).toHaveLength(1);
  });

  it('prune deletes stale transactions and cascades their decisions', async () => {
    const old = new Date(); old.setMonth(old.getMonth() - 7);
    await seedRaw('transactions', { id: 'told', merchant_name: 'Old', amount: 1, currency: 'USD',
      date: '2025-12-01', status: 'split', pending: false, created_at: old.toISOString() });
    await seedRaw('split_decisions', decision('told'));
    await upsertTransactions([plaidTx('t1')]);
    await pruneOldTransactions();
    expect(await getSplitDecision('told')).toBeNull();
    expect((await getHistoryTransactions()).find((h) => h.id === 'told')).toBeUndefined();
    expect(await getNewTransactions()).toHaveLength(1);
  });

  it('persistCombinedSplit writes every decision and marks each transaction split', async () => {
    await upsertTransactions([plaidTx('t1'), plaidTx('t2')]);
    await persistCombinedSplit([
      decision('t1', { splitwise_expense_id: 'exp', description: 'Trip' }),
      decision('t2', { splitwise_expense_id: 'exp', description: 'Trip' }),
    ]);
    expect(await getNewTransactions()).toHaveLength(0);
    expect(await getSplitDecision('t1')).toMatchObject({ splitwise_expense_id: 'exp' });
    expect(await getSplitDecision('t2')).toMatchObject({ splitwise_expense_id: 'exp' });
  });

  it('persistCombinedSplit rolls the whole group back when one row is a duplicate', async () => {
    await upsertTransactions([plaidTx('t1'), plaidTx('t2')]);
    await insertSplitDecision(decision('t2'));
    await expect(
      persistCombinedSplit([decision('t1'), decision('t2')])
    ).rejects.toBeTruthy();
    // t1 must be untouched: no decision row, still 'new'.
    expect(await getSplitDecision('t1')).toBeNull();
    expect((await getNewTransactions()).map((t) => t.id)).toContain('t1');
  });

  it('revertCombinedSplit deletes decisions and returns transactions to new', async () => {
    await upsertTransactions([plaidTx('t1'), plaidTx('t2')]);
    await persistCombinedSplit([decision('t1'), decision('t2')]);
    await revertCombinedSplit(['t1', 't2']);
    expect(await getSplitDecision('t1')).toBeNull();
    expect(await getSplitDecision('t2')).toBeNull();
    expect((await getNewTransactions()).map((t) => t.id).sort()).toEqual(['t1', 't2']);
  });

  it('revertCombinedSplit clears the amount lock on every member but keeps other locks (Important 3)', async () => {
    await upsertTransactions([plaidTx('t1', { amount: 10 }), plaidTx('t2', { amount: 20 })]);
    await updateTransactionFields('t1', { amount: 10, merchant_name: 'My Cafe' });
    await updateTransactionFields('t2', { amount: 20 });
    await persistCombinedSplit([decision('t1'), decision('t2')]);

    await revertCombinedSplit(['t1', 't2']);

    const [t1, t2] = await getTransactionsByIds(['t1', 't2']);
    expect(t1.edited_fields).toEqual(['merchant_name']);
    expect(t2.edited_fields).toEqual([]);
  });

  it('getTransactionsByIds returns matching rows and skips missing ids', async () => {
    await upsertTransactions([plaidTx('t1'), plaidTx('t2')]);
    const rows = await getTransactionsByIds(['t1', 'missing', 't2']);
    expect(rows.map((r) => r.id).sort()).toEqual(['t1', 't2']);
    expect(await getTransactionsByIds([])).toEqual([]);
  });

  it('groups combined splits by expense id with summed amount and member metadata', async () => {
    await upsertTransactions([
      plaidTx('t1', { amount: 10, date: '2026-07-02' }),
      plaidTx('t2', { amount: 15, date: '2026-07-01' }),
    ]);
    await updateTransactionStatus('t1', 'split');
    await updateTransactionStatus('t2', 'split');
    await insertSplitDecision(decision('t1', { splitwise_expense_id: 'exp_shared' }));
    await insertSplitDecision(decision('t2', { splitwise_expense_id: 'exp_shared' }));
    const history = await getHistoryTransactions();
    expect(history).toHaveLength(1);
    const [item] = history;
    expect(item.id).toBe('exp_shared');
    expect(item.amount).toBe(25);
    expect(item.combined).toEqual({
      expense_id: 'exp_shared',
      transaction_ids: ['t1', 't2'],
      count: 2,
    });
  });

  it('uses the decision description as the display title when present', async () => {
    await upsertTransactions([plaidTx('t1')]);
    await updateTransactionStatus('t1', 'split');
    await insertSplitDecision(decision('t1', { description: 'Team dinner' }));
    const [item] = await getHistoryTransactions();
    expect(item.merchant_name).toBe('Team dinner');
  });
});

describe('rekeyTransaction (IndexedDB)', () => {
  beforeEach(async () => {
    (globalThis as { indexedDB: IDBFactory }).indexedDB = new IDBFactory();
    resetDbForTests(); // drop the handle onto the previous factory
    await initDb();
  });

  it('returns not_found and writes nothing when the old id does not exist', async () => {
    const result = await rekeyTransaction('missing', plaidTx('new1'));
    expect(result).toBe('not_found');
    expect(await getTransactionsByIds(['new1'])).toEqual([]);
  });

  it('unchanged amount: preserves status/vacation_id/decision, clears pending, sets no review flag', async () => {
    await upsertTransactions([plaidTx('t1', { amount: 20, pending: true })], 'vac1');
    await updateTransactionStatus('t1', 'split');
    await insertSplitDecision(decision('t1', { friend_names: ['Ana'] }));

    const result = await rekeyTransaction('t1', plaidTx('new1', { amount: 20, pending: false }));

    expect(result).toBe('unchanged');
    expect(await getSplitDecision('t1')).toBeNull();
    const [row] = await getTransactionsByIds(['new1']);
    expect(row).toMatchObject({ status: 'split', pending: false, vacation_id: 'vac1' });
    expect(row.review_reason ?? null).toBeNull();
    const newDecision = await getSplitDecision('new1');
    expect(newDecision).toMatchObject({ transaction_id: 'new1', friend_names: ['Ana'] });
  });

  it('changed amount on a split row: flags amount_changed with the old amount, decision follows to the new id', async () => {
    await upsertTransactions([plaidTx('t1', { amount: 20 })]);
    await updateTransactionStatus('t1', 'split');
    await insertSplitDecision(decision('t1'));

    const result = await rekeyTransaction('t1', plaidTx('new1', { amount: 25 }));

    expect(result).toBe('changed');
    const [row] = await getTransactionsByIds(['new1']);
    expect(row.amount).toBe(25);
    expect(row.review_reason).toBe('amount_changed');
    expect(row.amount_changed_from).toBe(20);
    expect(await getSplitDecision('new1')).toMatchObject({ transaction_id: 'new1' });
  });

  it('changed amount on a new row: no review flag, new amount stored', async () => {
    await upsertTransactions([plaidTx('t1', { amount: 20 })]);

    const result = await rekeyTransaction('t1', plaidTx('new1', { amount: 25 }));

    expect(result).toBe('changed');
    const [row] = await getTransactionsByIds(['new1']);
    expect(row.amount).toBe(25);
    expect(row.review_reason ?? null).toBeNull();
  });

  it('changed amount on a skipped row: no review flag, new amount stored', async () => {
    await upsertTransactions([plaidTx('t1', { amount: 20 })]);
    await updateTransactionStatus('t1', 'skipped');

    const result = await rekeyTransaction('t1', plaidTx('new1', { amount: 25 }));

    expect(result).toBe('changed');
    const [row] = await getTransactionsByIds(['new1']);
    expect(row.review_reason ?? null).toBeNull();
  });

  it('conflict: a split row already occupying the posted id is never clobbered', async () => {
    await upsertTransactions([plaidTx('t1', { amount: 20 })]);
    await updateTransactionStatus('t1', 'split');
    await insertSplitDecision(decision('t1', { splitwise_expense_id: 'expMine' }));
    // A different transaction already holds the posted id AND its own expense.
    await upsertTransactions([plaidTx('new1', { amount: 99 })]);
    await updateTransactionStatus('new1', 'split');
    await insertSplitDecision(decision('new1', { splitwise_expense_id: 'expOther' }));

    const result = await rekeyTransaction('t1', plaidTx('new1', { amount: 25 }));

    expect(result).toBe('conflict');
    // Both rows survive untouched — neither Splitwise expense is stranded.
    expect(await getTransactionsByIds(['t1'])).toMatchObject([{ amount: 20, status: 'split' }]);
    expect(await getTransactionsByIds(['new1'])).toMatchObject([{ amount: 99, status: 'split' }]);
    expect(await getSplitDecision('t1')).toMatchObject({ splitwise_expense_id: 'expMine' });
    expect(await getSplitDecision('new1')).toMatchObject({ splitwise_expense_id: 'expOther' });
  });

  it('duplicate: a non-split row occupying the posted id is replaced by the rekeyed row', async () => {
    await upsertTransactions([plaidTx('t1', { amount: 20 })]);
    await updateTransactionStatus('t1', 'split');
    await insertSplitDecision(decision('t1', { splitwise_expense_id: 'expMine', friend_names: ['Ana'] }));
    // The posted transaction was already inserted as a fresh 'new' row.
    await upsertTransactions([plaidTx('new1', { amount: 25 })]);

    const result = await rekeyTransaction('t1', plaidTx('new1', { amount: 25 }));

    expect(result).toBe('changed');
    expect(await getTransactionsByIds(['t1'])).toEqual([]);
    const rows = await getTransactionsByIds(['new1']);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: 'split', amount: 25, amount_changed_from: 20 });
    expect(await getSplitDecision('new1')).toMatchObject({ splitwise_expense_id: 'expMine', friend_names: ['Ana'] });
    // The duplicate is gone from the Transactions list, not left behind.
    expect(await getNewTransactions()).toEqual([]);
  });

  it('a locked amount is not re-raised into review on a same-id rekey (Important 3)', async () => {
    await upsertTransactions([plaidTx('t1', { amount: 20 })]);
    await updateTransactionFields('t1', { amount: 20 }); // locks amount while still 'new'
    await updateTransactionStatus('t1', 'split');
    await insertSplitDecision(decision('t1'));

    const result = await rekeyTransaction('t1', plaidTx('t1', { amount: 25 }));

    expect(result).toBe('changed');
    const [row] = await getTransactionsByIds(['t1']);
    expect(row.amount).toBe(20); // locked — the posted amount is not written
    expect(row.review_reason ?? null).toBeNull();
    expect(row.amount_changed_from ?? null).toBeNull();
  });
});

describe('markTransactionsReversed (IndexedDB)', () => {
  beforeEach(async () => {
    (globalThis as { indexedDB: IDBFactory }).indexedDB = new IDBFactory();
    resetDbForTests(); // drop the handle onto the previous factory
    await initDb();
  });

  it('keeps and flags a split row as reversed', async () => {
    await upsertTransactions([plaidTx('t1')]);
    await updateTransactionStatus('t1', 'split');
    await insertSplitDecision(decision('t1'));

    const kept = await markTransactionsReversed(['t1']);

    expect(kept).toEqual(['t1']);
    const [row] = await getTransactionsByIds(['t1']);
    expect(row.review_reason).toBe('reversed');
    expect(row.status).toBe('split');
    expect(await getSplitDecision('t1')).not.toBeNull();
  });

  it('deletes a new/skipped row along with its decision', async () => {
    await upsertTransactions([plaidTx('t1')]);

    const kept = await markTransactionsReversed(['t1']);

    expect(kept).toEqual([]);
    expect(await getTransactionsByIds(['t1'])).toEqual([]);
    expect(await getSplitDecision('t1')).toBeNull();
  });

  it('is a no-op for an empty list', async () => {
    const kept = await markTransactionsReversed([]);
    expect(kept).toEqual([]);
  });
});

describe('getReviewTransactions / clearReview (IndexedDB)', () => {
  beforeEach(async () => {
    (globalThis as { indexedDB: IDBFactory }).indexedDB = new IDBFactory();
    resetDbForTests(); // drop the handle onto the previous factory
    await initDb();
  });

  it('returns a single review row with the review reason and amounts', async () => {
    await upsertTransactions([plaidTx('t1', { amount: 20 })]);
    await updateTransactionStatus('t1', 'split');
    await insertSplitDecision(decision('t1', { splitwise_expense_id: 'exp1', friend_names: ['Ana'] }));
    await rekeyTransaction('t1', plaidTx('new1', { amount: 25 }));

    const items = await getReviewTransactions();

    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      id: 'new1', reason: 'amount_changed', amount: 25, amount_changed_from: 20,
      expense_id: 'exp1', transaction_ids: ['new1'], member_transaction_ids: ['new1'],
    });
    expect(items[0].split.friend_names).toEqual(['Ana']);
  });

  it('groups combined-split members sharing an expense id, summing both amounts', async () => {
    await upsertTransactions([plaidTx('t1', { amount: 12 }), plaidTx('t2', { amount: 8 })]);
    await persistCombinedSplit([
      decision('t1', { splitwise_expense_id: 'expShared' }),
      decision('t2', { splitwise_expense_id: 'expShared' }),
    ]);
    await rekeyTransaction('t1', plaidTx('new1', { amount: 15 }));
    await rekeyTransaction('t2', plaidTx('new2', { amount: 10 }));

    const items = await getReviewTransactions();

    expect(items).toHaveLength(1);
    expect(items[0].amount).toBe(25);
    expect(items[0].amount_changed_from).toBe(20);
    expect(items[0].transaction_ids.slice().sort()).toEqual(['new1', 'new2']);
    expect(items[0].member_transaction_ids.slice().sort()).toEqual(['new1', 'new2']);
  });

  it('a combined split with one changed and one unchanged member sums the true expense total (Critical 1)', async () => {
    // t1 posts at 15 (changed from 12, flagged); t2 never changes and stays
    // at 20 — the widened filter still pulls it in as an unflagged sibling.
    await upsertTransactions([plaidTx('t1', { amount: 12 }), plaidTx('t2', { amount: 20 })]);
    await persistCombinedSplit([
      decision('t1', { splitwise_expense_id: 'expShared' }),
      decision('t2', { splitwise_expense_id: 'expShared' }),
    ]);
    await rekeyTransaction('t1', plaidTx('new1', { amount: 15 }));

    const items = await getReviewTransactions();

    expect(items).toHaveLength(1);
    // True total: 15 + 20 = 35, not the flagged-only 15.
    expect(items[0].amount).toBe(35);
    expect(items[0].amount_changed_from).toBe(32);
    expect(items[0].transaction_ids).toEqual(['new1']);
    expect(items[0].member_transaction_ids.slice().sort()).toEqual(['new1', 't2']);
  });

  it('a combined group with any reversed member reads as reversed', async () => {
    await upsertTransactions([plaidTx('t1', { amount: 12 }), plaidTx('t2', { amount: 8 })]);
    await persistCombinedSplit([
      decision('t1', { splitwise_expense_id: 'expShared' }),
      decision('t2', { splitwise_expense_id: 'expShared' }),
    ]);
    await rekeyTransaction('t1', plaidTx('new1', { amount: 15 })); // amount_changed
    await markTransactionsReversed(['t2']);                        // reversed

    const items = await getReviewTransactions();

    expect(items).toHaveLength(1);
    // A stranded Splitwise expense outranks a mere amount change.
    expect(items[0].reason).toBe('reversed');
  });

  it('surfaces a reversed row with a null amount_changed_from', async () => {
    await upsertTransactions([plaidTx('t1')]);
    await updateTransactionStatus('t1', 'split');
    await insertSplitDecision(decision('t1', { splitwise_expense_id: 'exp9' }));
    await markTransactionsReversed(['t1']);

    const [item] = await getReviewTransactions();
    expect(item.reason).toBe('reversed');
    expect(item.amount_changed_from).toBeNull();
  });

  it('clearReview clears the review flag and the transaction drops out of the queue', async () => {
    await upsertTransactions([plaidTx('t1', { amount: 20 })]);
    await updateTransactionStatus('t1', 'split');
    await insertSplitDecision(decision('t1'));
    await rekeyTransaction('t1', plaidTx('new1', { amount: 25 }));
    expect(await getReviewTransactions()).toHaveLength(1);

    await clearReview(['new1']);

    expect(await getReviewTransactions()).toHaveLength(0);
    const [row] = await getTransactionsByIds(['new1']);
    expect(row.review_reason ?? null).toBeNull();
    expect(row.amount_changed_from ?? null).toBeNull();
  });

  test('a split whose push is still queued reports a null splitwise_expense_id', async () => {
    await upsertTransactions([plaidTx('p1', { amount: 20 })]);
    await insertSplitDecision({
      id: 'd1',
      transaction_id: 'p1',
      splitwise_expense_id: null,
      friend_ids: ['f1'],
      friend_names: ['Alice'],
      amount_each: 10,
      created_at: '2026-07-01T00:00:00.000Z',
    });
    await updateTransactionStatus('p1', 'split');
    await markTransactionsReversed(['p1']);

    const [item] = await getReviewTransactions();
    expect(item.splitwise_expense_id).toBeNull();
    // The grouping key still falls back to the transaction id so combined rows collapse.
    expect(item.expense_id).toBe('p1');
  });

  test('a pushed split reports its Splitwise expense id in both fields', async () => {
    await upsertTransactions([plaidTx('p1', { amount: 20 })]);
    await insertSplitDecision({
      id: 'd1',
      transaction_id: 'p1',
      splitwise_expense_id: 'e99',
      friend_ids: ['f1'],
      friend_names: ['Alice'],
      amount_each: 10,
      created_at: '2026-07-01T00:00:00.000Z',
    });
    await updateTransactionStatus('p1', 'split');
    await markTransactionsReversed(['p1']);

    const [item] = await getReviewTransactions();
    expect(item.splitwise_expense_id).toBe('e99');
    expect(item.expense_id).toBe('e99');
  });
});

describe('vacation CRUD (IndexedDB)', () => {
  beforeEach(async () => {
    (globalThis as { indexedDB: IDBFactory }).indexedDB = new IDBFactory(); // fresh DB per test
    resetDbForTests(); // drop the handle onto the previous factory
    await initDb();
  });

  test('createVacation inserts a draft row and returns it', async () => {
    const v = await createVacation({ name: 'Hawaii' });
    expect(v).toMatchObject({ name: 'Hawaii', status: 'draft', start_date: null, end_date: null });
    const all = await getVacations();
    expect(all.map((x) => x.id)).toContain(v.id);
  });

  test('createVacation rejects an overlapping dated range', async () => {
    await createVacation({ name: 'Ski trip', start_date: '2026-08-01', end_date: '2026-08-10' });
    await expect(
      createVacation({ name: 'Hawaii', start_date: '2026-08-05', end_date: '2026-08-15' })
    ).rejects.toBeInstanceOf(VacationConflictError);
  });

  test('createVacation allows adjacent non-overlapping dated ranges', async () => {
    await createVacation({ name: 'Ski trip', start_date: '2026-08-01', end_date: '2026-08-10' });
    const v = await createVacation({ name: 'Hawaii', start_date: '2026-08-11', end_date: '2026-08-20' });
    expect(v.name).toBe('Hawaii');
  });

  test('getVacation returns null when not found', async () => {
    expect(await getVacation('missing')).toBeNull();
  });

  test('getActiveVacation returns null until one is started', async () => {
    const v = await createVacation({ name: 'Hawaii' });
    expect(await getActiveVacation()).toBeNull();
    await startVacation(v.id);
    expect((await getActiveVacation())?.id).toBe(v.id);
  });

  test('startVacation throws when another vacation is active', async () => {
    const a = await createVacation({ name: 'A' });
    const b = await createVacation({ name: 'B' });
    await startVacation(a.id);
    await expect(startVacation(b.id)).rejects.toBeInstanceOf(VacationConflictError);
  });

  test('endVacation flips status to ended', async () => {
    const v = await createVacation({ name: 'Hawaii' });
    await startVacation(v.id);
    await endVacation(v.id);
    expect((await getVacation(v.id))?.status).toBe('ended');
  });

  test('deleteVacation unassigns pending transactions then removes the vacation', async () => {
    const v = await createVacation({ name: 'Hawaii' });
    // Seed the row directly via the raw IDB helper (not upsertTransactions +
    // assignTransactionsToVacation — both gain vacation-awareness in Task 3,
    // which lands after this one) so this task's test suite is self-contained.
    await seedRaw('transactions', {
      id: 't1', merchant_name: 'Cafe', amount: 20, currency: 'USD', date: '2026-08-01',
      status: 'new', pending: false, created_at: new Date().toISOString(), vacation_id: v.id,
    });
    await deleteVacation(v.id);
    expect(await getVacation(v.id)).toBeNull();
    const [row] = await getNewTransactions();
    expect(row.vacation_id).toBeFalsy();
  });
});

describe('vacation transaction capture & history (IndexedDB)', () => {
  beforeEach(async () => {
    (globalThis as { indexedDB: IDBFactory }).indexedDB = new IDBFactory(); // fresh DB per test
    resetDbForTests(); // drop the handle onto the previous factory
    await initDb();
  });

  it('getNewTransactions excludes vacation-assigned rows', async () => {
    const v = await createVacation({ name: 'Hawaii' });
    await upsertTransactions([plaidTx('t1'), plaidTx('t2')]);
    await assignTransactionsToVacation(v.id, ['t1']);
    const rows = await getNewTransactions();
    expect(rows.map((r) => r.id)).toEqual(['t2']);
  });

  it('upsertTransactions stamps new rows with the active vacation id', async () => {
    const v = await createVacation({ name: 'Hawaii' });
    await startVacation(v.id);
    await upsertTransactions([plaidTx('t1')], v.id);
    const [row] = await getVacationPendingTransactions(v.id);
    expect(row.id).toBe('t1');
  });

  it('upsertTransactions does not stamp when no vacation id is passed', async () => {
    await upsertTransactions([plaidTx('t1')]);
    const [row] = await getNewTransactions();
    expect(row.vacation_id).toBeFalsy();
  });

  it('assignTransactionsToVacation only moves eligible (new, unassigned) rows', async () => {
    const v = await createVacation({ name: 'Hawaii' });
    await upsertTransactions([plaidTx('t1'), plaidTx('t2')]);
    await updateTransactionStatus('t2', 'skipped');
    await assignTransactionsToVacation(v.id, ['t1', 't2']);
    const pending = await getVacationPendingTransactions(v.id);
    expect(pending.map((r) => r.id)).toEqual(['t1']);
  });

  it('removeTransactionFromVacation returns a transaction to the main list', async () => {
    const v = await createVacation({ name: 'Hawaii' });
    await upsertTransactions([plaidTx('t1')]);
    await assignTransactionsToVacation(v.id, ['t1']);
    await removeTransactionFromVacation('t1');
    expect((await getNewTransactions()).map((r) => r.id)).toEqual(['t1']);
    expect(await getVacationPendingTransactions(v.id)).toHaveLength(0);
  });

  it('getVacationHistory scopes combined-split grouping to the vacation', async () => {
    const v = await createVacation({ name: 'Hawaii' });
    await upsertTransactions([plaidTx('t1'), plaidTx('t2'), plaidTx('t3')]);
    await assignTransactionsToVacation(v.id, ['t1', 't2']);
    await persistCombinedSplit([
      decision('t1', { splitwise_expense_id: 'exp_shared' }),
      decision('t2', { splitwise_expense_id: 'exp_shared' }),
    ]);
    await updateTransactionStatus('t3', 'split');
    await insertSplitDecision(decision('t3', { splitwise_expense_id: 'exp_other' }));
    const history = await getVacationHistory(v.id);
    expect(history).toHaveLength(1);
    expect(history[0].combined?.count).toBe(2);
  });

  it('updateVacationDates rewrites the dates of an existing vacation', async () => {
    const v = await createVacation({ name: 'Hawaii', start_date: '2030-01-01', end_date: '2030-01-10' });
    await updateVacationDates(v.id, '2030-02-01', '2030-02-14');
    const updated = await getVacation(v.id);
    expect([updated?.start_date, updated?.end_date]).toEqual(['2030-02-01', '2030-02-14']);
  });

  it('updateVacationDates clears both dates, turning the vacation manual', async () => {
    const v = await createVacation({ name: 'Hawaii', start_date: '2030-01-01', end_date: '2030-01-10' });
    await updateVacationDates(v.id, null, null);
    const updated = await getVacation(v.id);
    expect([updated?.start_date, updated?.end_date]).toEqual([null, null]);
  });

  it('updateVacationDates rejects a range overlapping another vacation', async () => {
    await createVacation({ name: 'A', start_date: '2030-01-01', end_date: '2030-01-10' });
    const b = await createVacation({ name: 'B', start_date: '2030-02-01', end_date: '2030-02-10' });
    await expect(updateVacationDates(b.id, '2030-01-05', '2030-01-15')).rejects.toBeInstanceOf(
      VacationConflictError
    );
    // The rejected write must not have landed.
    expect((await getVacation(b.id))?.start_date).toBe('2030-02-01');
  });

  it('updateVacationDates does not treat a vacation as overlapping itself', async () => {
    const v = await createVacation({ name: 'Hawaii', start_date: '2030-01-01', end_date: '2030-01-10' });
    // Same range re-saved, and a range that still covers its own old one: both
    // only "overlap" this vacation, which the self-exclusion has to ignore.
    await expect(updateVacationDates(v.id, '2030-01-01', '2030-01-10')).resolves.toBeUndefined();
    await expect(updateVacationDates(v.id, '2030-01-05', '2030-01-20')).resolves.toBeUndefined();
    expect((await getVacation(v.id))?.end_date).toBe('2030-01-20');
  });

  it('updateVacationDates ignores overlap with an ended vacation', async () => {
    const a = await createVacation({ name: 'A', start_date: '2030-01-01', end_date: '2030-01-10' });
    await endVacation(a.id);
    const b = await createVacation({ name: 'B', start_date: '2030-02-01', end_date: '2030-02-10' });
    // Only draft and active vacations claim a date range, matching createVacation.
    await expect(updateVacationDates(b.id, '2030-01-05', '2030-01-15')).resolves.toBeUndefined();
  });

  it('reconcileVacationStatuses activates a draft whose start date has arrived', async () => {
    const v = await createVacation({ name: 'Hawaii', start_date: localDate(-1), end_date: '2099-01-01' });
    await reconcileVacationStatuses();
    expect((await getVacation(v.id))?.status).toBe('active');
  });

  it('reconcileVacationStatuses ends an active vacation whose end date has passed', async () => {
    const v = await createVacation({
      name: 'Hawaii',
      start_date: localDate(-5),
      end_date: localDate(-1),
    });
    await startVacation(v.id);
    await reconcileVacationStatuses();
    expect((await getVacation(v.id))?.status).toBe('ended');
  });

  it('reconcileVacationStatuses does not touch dateless (manual) vacations', async () => {
    const v = await createVacation({ name: 'Manual' });
    await reconcileVacationStatuses();
    expect((await getVacation(v.id))?.status).toBe('draft');
  });

  it('reconcileVacationStatuses activates at most one of two due, open-ended drafts', async () => {
    // Both have start_date in the past and no end_date, so createVacation's
    // overlap check (which only runs when both dates are set) never rejects
    // the second one — this is the scenario the native LIMIT-1 fix guards.
    const startDate = localDate(-3);
    const a = await createVacation({ name: 'A', start_date: startDate });
    const b = await createVacation({ name: 'B', start_date: startDate });
    await reconcileVacationStatuses();
    const statuses = [(await getVacation(a.id))?.status, (await getVacation(b.id))?.status];
    expect(statuses.filter((s) => s === 'active')).toHaveLength(1);
  });

  it('reconcileVacationStatuses ends a draft immediately if both its dates have already elapsed, without blocking a later activation', async () => {
    const elapsed = await createVacation({
      name: 'Elapsed', start_date: localDate(-10), end_date: localDate(-5),
    });
    const current = await createVacation({
      name: 'Current', start_date: localDate(-1),
    });
    await reconcileVacationStatuses();
    expect((await getVacation(elapsed.id))?.status).toBe('ended');
    expect((await getVacation(current.id))?.status).toBe('active');
  });

  it('reconcileVacationStatuses activates a new draft the same day an active vacation elapses', async () => {
    const a = await createVacation({
      name: 'A', start_date: localDate(-10), end_date: localDate(-1),
    });
    await startVacation(a.id);
    const b = await createVacation({ name: 'B', start_date: localDate(0), end_date: null });
    await reconcileVacationStatuses();
    expect((await getVacation(a.id))?.status).toBe('ended');
    expect((await getVacation(b.id))?.status).toBe('active');
  });
});

describe('stored Plaid category and merchant memory (IndexedDB)', () => {
  beforeEach(async () => {
    (globalThis as { indexedDB: IDBFactory }).indexedDB = new IDBFactory(); // fresh DB per test
    resetDbForTests(); // drop the handle onto the previous factory
    await initDb();
  });

  test('web: upsertTransactions stores the detailed Plaid category', async () => {
    await upsertTransactions([plaidTx('w1', {
      personal_finance_category: { primary: 'ENTERTAINMENT', detailed: 'ENTERTAINMENT_VIDEO_GAMES' },
    })]);
    const [tx] = await getTransactionsByIds(['w1']);
    expect(tx.plaid_category).toBe('ENTERTAINMENT_VIDEO_GAMES');
  });

  test('web: upsertTransactions stores null when Plaid sends no category', async () => {
    await upsertTransactions([plaidTx('w2')]);
    const [tx] = await getTransactionsByIds(['w2']);
    expect(tx.plaid_category ?? null).toBeNull();
  });

  test('web: merchant memory round-trips', async () => {
    await setMerchantBucket('starbucks', 'needs');
    await setMerchantBucket('amazon', 'shopping');
    await expect(getMerchantBuckets()).resolves.toEqual({ starbucks: 'needs', amazon: 'shopping' });
  });

  test('web: setMerchantBucket overwrites an existing key', async () => {
    await setMerchantBucket('starbucks', 'needs');
    await setMerchantBucket('starbucks', 'food');
    await expect(getMerchantBuckets()).resolves.toEqual({ starbucks: 'food' });
  });
});

describe('materializing buckets on commit, and manual re-tagging (IndexedDB)', () => {
  beforeEach(async () => {
    (globalThis as { indexedDB: IDBFactory }).indexedDB = new IDBFactory(); // fresh DB per test
    resetDbForTests(); // drop the handle onto the previous factory
    await initDb();
  });

  test('web: skipping materializes an auto bucket from the Plaid category', async () => {
    await upsertTransactions([plaidTx('b1', {
      merchant_name: 'Safeway',
      personal_finance_category: { primary: 'FOOD_AND_DRINK', detailed: 'FOOD_AND_DRINK_GROCERIES' },
    })]);
    await updateTransactionStatus('b1', 'skipped');
    const [tx] = await getTransactionsByIds(['b1']);
    expect(tx.bucket).toBe('needs');
    expect(tx.bucket_source).toBe('auto');
  });

  test('web: an uncommitted transaction has no bucket', async () => {
    await upsertTransactions([plaidTx('b2', { merchant_name: 'Safeway' })]);
    const [tx] = await getTransactionsByIds(['b2']);
    expect(tx.bucket ?? null).toBeNull();
  });

  test('web: merchant memory beats the Plaid category at commit time', async () => {
    await setMerchantBucket('safeway', 'shopping');
    await upsertTransactions([plaidTx('b3', {
      merchant_name: 'Safeway',
      personal_finance_category: { primary: 'FOOD_AND_DRINK', detailed: 'FOOD_AND_DRINK_GROCERIES' },
    })]);
    await updateTransactionStatus('b3', 'skipped');
    const [tx] = await getTransactionsByIds(['b3']);
    expect(tx.bucket).toBe('shopping');
  });

  test('web: a pre-commit manual tag survives the commit', async () => {
    await upsertTransactions([plaidTx('b4', {
      merchant_name: 'Safeway',
      personal_finance_category: { primary: 'FOOD_AND_DRINK', detailed: 'FOOD_AND_DRINK_GROCERIES' },
    })]);
    await setTransactionBucket('b4', 'experiences');
    await updateTransactionStatus('b4', 'split');
    const [tx] = await getTransactionsByIds(['b4']);
    expect(tx.bucket).toBe('experiences');
    expect(tx.bucket_source).toBe('manual');
  });

  test('web: a vacation transaction commits to travel regardless of category', async () => {
    const v = await createVacation({ name: 'Trip', start_date: '2026-09-01', end_date: '2026-09-08' });
    await upsertTransactions([plaidTx('b5', {
      merchant_name: 'Best Buy',
      personal_finance_category: { primary: 'GENERAL_MERCHANDISE', detailed: 'GENERAL_MERCHANDISE_ELECTRONICS' },
    })]);
    await assignTransactionsToVacation(v.id, ['b5']);
    await updateTransactionStatus('b5', 'skipped');
    const [tx] = await getTransactionsByIds(['b5']);
    expect(tx.bucket).toBe('travel');
    expect(tx.bucket_source).toBe('vacation');
  });

  test('web: setTransactionBucket refuses to re-tag a vacation transaction', async () => {
    const v = await createVacation({ name: 'Trip2', start_date: '2026-10-01', end_date: '2026-10-08' });
    await upsertTransactions([plaidTx('b6')]);
    await assignTransactionsToVacation(v.id, ['b6']);
    await expect(setTransactionBucket('b6', 'food')).rejects.toThrow(BucketLockedError);
  });

  test('web: setTransactionBucket teaches the merchant memory', async () => {
    await upsertTransactions([plaidTx('b7', { merchant_name: 'STARBUCKS #4471' })]);
    await setTransactionBucket('b7', 'needs');
    await expect(getMerchantBuckets()).resolves.toMatchObject({ starbucks: 'needs' });
  });

  test('web: re-tagging is forward-only and leaves already-bucketed rows alone', async () => {
    await upsertTransactions([
      plaidTx('b8', { merchant_name: 'Chipotle' }),
      plaidTx('b9', { merchant_name: 'Chipotle' }),
    ]);
    await updateTransactionStatus('b8', 'skipped');   // commits as food, via keyword
    await updateTransactionStatus('b9', 'skipped');
    await setTransactionBucket('b9', 'needs');        // re-tag one of them
    const [older] = await getTransactionsByIds(['b8']);
    expect(older.bucket).toBe('food');                // unchanged
  });

  test('web: re-committing an already-bucketed row does not promote its source to manual', async () => {
    await upsertTransactions([plaidTx('rc1', { merchant_name: 'Chipotle' })]);
    await updateTransactionStatus('rc1', 'skipped');   // commits as 'food' / 'auto', via keyword
    let [tx] = await getTransactionsByIds(['rc1']);
    expect(tx.bucket_source).toBe('auto');

    // Re-commit the same row (simulating History's split-after-skip flow).
    await updateTransactionStatus('rc1', 'split');
    [tx] = await getTransactionsByIds(['rc1']);
    expect(tx.bucket).toBe('food');
    expect(tx.bucket_source).toBe('auto');   // still auto, not silently promoted
  });

  test('web: combined splits materialize a bucket for every member', async () => {
    await upsertTransactions([
      plaidTx('c1', { merchant_name: 'Chipotle', amount: 20 }),
      plaidTx('c2', { merchant_name: 'AMC Theatres', amount: 30 }),
    ]);
    await persistCombinedSplit([
      { id: 'd1', transaction_id: 'c1', splitwise_expense_id: 'e1', friend_ids: ['f1'], friend_names: ['A'], amount_each: 25, created_at: '2026-08-01T00:00:00Z' },
      { id: 'd2', transaction_id: 'c2', splitwise_expense_id: 'e1', friend_ids: ['f1'], friend_names: ['A'], amount_each: 25, created_at: '2026-08-01T00:00:00Z' },
    ]);
    const rows = await getTransactionsByIds(['c1', 'c2']);
    expect(rows.find((r) => r.id === 'c1')!.bucket).toBe('food');
    expect(rows.find((r) => r.id === 'c2')!.bucket).toBe('experiences');
  });

  test('web: reverting to new drops an auto bucket but keeps a manual one', async () => {
    await upsertTransactions([
      plaidTx('r1', { merchant_name: 'Chipotle' }),
      plaidTx('r2', { merchant_name: 'Chipotle' }),
    ]);
    await updateTransactionStatus('r1', 'skipped');
    await setTransactionBucket('r2', 'shopping');
    await updateTransactionStatus('r2', 'skipped');

    await updateTransactionStatus('r1', 'new');
    await updateTransactionStatus('r2', 'new');

    const rows = await getTransactionsByIds(['r1', 'r2']);
    expect(rows.find((r) => r.id === 'r1')!.bucket ?? null).toBeNull();
    expect(rows.find((r) => r.id === 'r2')!.bucket).toBe('shopping');
  });

  test('web: reverting to new drops a vacation bucket too, and does not strand the row in Travel', async () => {
    const v = await createVacation({ name: 'Trip3', start_date: '2026-11-01', end_date: '2026-11-08' });
    await upsertTransactions([plaidTx('r3', { merchant_name: 'Best Buy' })]);
    await assignTransactionsToVacation(v.id, ['r3']);
    await updateTransactionStatus('r3', 'skipped');
    const [committed] = await getTransactionsByIds(['r3']);
    expect(committed.bucket).toBe('travel');
    expect(committed.bucket_source).toBe('vacation');

    // Revert the split/skip — this is the step that used to leave a stale
    // 'vacation' bucket in place because the old predicate only cleared
    // 'auto'.
    await updateTransactionStatus('r3', 'new');
    const [reverted] = await getTransactionsByIds(['r3']);
    expect(reverted.bucket ?? null).toBeNull();
    expect(reverted.bucket_source ?? null).toBeNull();

    // End-to-end strand check: now remove it from the vacation entirely.
    // removeTransactionFromVacation only requires status = 'new' and nulls
    // vacation_id without touching bucket, so if the revert above had left
    // the 'vacation' bucket in place, resolveBucket's rule 1 (vacation_id)
    // would no longer fire and rule 2 (an existing bucket) would return the
    // stale 'travel' as 'manual' forever — permanently stranding the row in
    // Travel with no way out. Assert that does not happen.
    await removeTransactionFromVacation('r3');
    const [removed] = await getTransactionsByIds(['r3']);
    expect(removed.vacation_id ?? null).toBeNull();
    expect(removed.bucket ?? null).toBeNull();

    // And it must re-resolve cleanly if committed again, rather than being
    // stuck on the stale value.
    await updateTransactionStatus('r3', 'skipped');
    const [recommitted] = await getTransactionsByIds(['r3']);
    expect(recommitted.bucket).toBe('shopping'); // Best Buy, via keyword
    expect(recommitted.bucket_source).toBe('auto');
  });
});

describe('getSpendingRows (IndexedDB)', () => {
  beforeEach(async () => {
    (globalThis as { indexedDB: IDBFactory }).indexedDB = new IDBFactory(); // fresh DB per test
    resetDbForTests(); // drop the handle onto the previous factory
    await initDb();
  });

  test('web: getSpendingRows returns only committed, bucketed rows', async () => {
    await upsertTransactions([
      plaidTx('s1', { merchant_name: 'Chipotle' }),
      plaidTx('s2', { merchant_name: 'Safeway' }),
      plaidTx('s3', { merchant_name: 'Uncommitted' }),
    ]);
    await updateTransactionStatus('s1', 'skipped');
    await updateTransactionStatus('s2', 'skipped');
    const rows = await getSpendingRows();
    expect(rows.map((r) => r.id).sort()).toEqual(['s1', 's2']);
  });

  test('web: getSpendingRows joins the split decision and the vacation', async () => {
    const v = await createVacation({ name: 'Trip', start_date: '2026-09-01', end_date: '2026-09-08' });
    await upsertTransactions([plaidTx('s4', { amount: 50 })]);
    await assignTransactionsToVacation(v.id, ['s4']);
    await insertSplitDecision({
      id: 'd4', transaction_id: 's4', splitwise_expense_id: 'e4',
      friend_ids: ['f1'], friend_names: ['A'], amount_each: 25,
      created_at: '2026-08-01T00:00:00Z',
    });
    await updateTransactionStatus('s4', 'split');

    const row = (await getSpendingRows()).find((r) => r.id === 's4')!;
    expect(row.splitwise_expense_id).toBe('e4');
    expect(row.amount_each).toBe(25);
    expect(row.vacation_start_date).toBe('2026-09-01');
    expect(row.vacation_name).toBe('Trip');
    expect(row.bucket).toBe('travel');
  });

  test('web: getSpendingRows leaves vacation_name null for an unattached row', async () => {
    await upsertTransactions([plaidTx('s5', { amount: 50 })]);
    await updateTransactionStatus('s5', 'skipped');
    const row = (await getSpendingRows()).find((r) => r.id === 's5')!;
    expect(row.vacation_name).toBeNull();
  });
});

describe('history rows carry their bucket (IndexedDB)', () => {
  beforeEach(async () => {
    (globalThis as { indexedDB: IDBFactory }).indexedDB = new IDBFactory(); // fresh DB per test
    resetDbForTests(); // drop the handle onto the previous factory
    await initDb();
  });

  test('web: history rows carry their bucket', async () => {
    await upsertTransactions([plaidTx('h1', { merchant_name: 'Chipotle' })]);
    await updateTransactionStatus('h1', 'skipped');
    const item = (await getHistoryTransactions()).find((i) => i.id === 'h1')!;
    expect(item.bucket).toBe('food');
  });

  test('web: a combined history row carries the first member bucket and its member ids', async () => {
    await upsertTransactions([
      plaidTx('h2', { merchant_name: 'Chipotle', amount: 20, date: '2026-08-02' }),
      plaidTx('h3', { merchant_name: 'AMC Theatres', amount: 30, date: '2026-08-02' }),
    ]);
    await persistCombinedSplit([
      { id: 'dh2', transaction_id: 'h2', splitwise_expense_id: 'eh', friend_ids: ['f1'], friend_names: ['A'], amount_each: 25, created_at: '2026-08-02T00:00:00Z' },
      { id: 'dh3', transaction_id: 'h3', splitwise_expense_id: 'eh', friend_ids: ['f1'], friend_names: ['A'], amount_each: 25, created_at: '2026-08-02T00:00:00Z' },
    ]);
    const item = (await getHistoryTransactions()).find((i) => i.combined?.expense_id === 'eh')!;
    expect(item.combined!.transaction_ids.sort()).toEqual(['h2', 'h3']);
    expect(item.bucket).toBeTruthy();
  });
});

describe('splitwise inbox (web)', () => {
  beforeEach(async () => {
    (globalThis as { indexedDB: IDBFactory }).indexedDB = new IDBFactory(); // fresh DB per test
    resetDbForTests(); // drop the handle onto the previous factory
    await initDb();
  });

  function item(over: Partial<SplitwiseInboxItem> = {}): SplitwiseInboxItem {
    return {
      expense_id: '555', description: 'Dinner', cost: 60, currency: 'USD',
      date: '2026-08-20', payer_name: 'Alice Ng', my_share: 30,
      participants: [{ id: '200', name: 'Alice Ng' }], group_id: null,
      state: 'pending', fetched_at: '2026-08-24T00:00:00.000Z',
      ...over,
    };
  }

  it('round-trips a pending inbox item', async () => {
    await upsertInboxItem(item());
    expect(await getSplitwiseInbox()).toEqual([item()]);
  });

  it('hides dismissed items from the inbox', async () => {
    await upsertInboxItem(item());
    await dismissInboxItem('555');
    expect(await getSplitwiseInbox()).toEqual([]);
  });

  it('upsert does not resurrect a dismissed item', async () => {
    await upsertInboxItem(item());
    await dismissInboxItem('555');
    await upsertInboxItem(item({ cost: 90 }));
    expect(await getSplitwiseInbox()).toEqual([]);
    expect((await getLocalExpenseState('555')).dismissed).toBe(true);
  });

  it('accept writes a transaction whose amount is the full cost and share is the user\'s', async () => {
    await upsertInboxItem(item());
    await acceptSplitwiseExpense(item(), 'food', null);
    const [row] = await getHistoryTransactions();
    expect(row.id).toBe('sw:555');
    expect(row.amount).toBe(60);
    expect(row.split?.amount_each).toBe(30);
    expect(await getSplitwiseInbox()).toEqual([]);
  });

  it('accept surfaces the expense source and payer on the history row', async () => {
    await acceptSplitwiseExpense(item(), 'food', null);
    const [row] = await getHistoryTransactions();
    expect(row.source).toBe('splitwise');
    expect(row.payer_name).toBe('Alice Ng');
  });

  it('accept into a vacation locks the bucket to travel', async () => {
    await acceptSplitwiseExpense(item(), 'food', 'vac1');
    const [row] = await getHistoryTransactions();
    expect(row.bucket).toBe('travel');
    expect(row.vacation_id).toBe('vac1');
  });

  it('update rewrites amounts and preserves the user\'s bucket', async () => {
    await acceptSplitwiseExpense(item(), 'food', null);
    await updateImportedExpense(item({ cost: 80, my_share: 40 }));
    const [row] = await getHistoryTransactions();
    expect(row.amount).toBe(80);
    expect(row.split?.amount_each).toBe(40);
    expect(row.bucket).toBe('food');
  });

  it('delete with a tombstone removes the row and blocks re-offering', async () => {
    await acceptSplitwiseExpense(item(), 'food', null);
    await deleteImportedExpense('555', true);
    expect(await getHistoryTransactions()).toEqual([]);
    expect(await getLocalExpenseState('555')).toEqual({ imported: false, dismissed: true });
  });

  it('delete without a tombstone leaves nothing behind', async () => {
    await acceptSplitwiseExpense(item(), 'food', null);
    await deleteImportedExpense('555', false);
    expect(await getLocalExpenseState('555')).toEqual({ imported: false, dismissed: false });
  });

  test('updateInboxItemFields writes the value and records the lock', async () => {
    await upsertInboxItem(inboxItem('e1', { description: 'Dinner' }));

    await updateInboxItemFields('e1', { description: 'Birthday dinner', my_share: 25 });

    const [inboxRow] = await getSplitwiseInbox();
    expect(inboxRow.description).toBe('Birthday dinner');
    expect(inboxRow.my_share).toBe(25);
    expect(inboxRow.edited_fields).toEqual(['description', 'my_share']);
  });

  test('upsertInboxItem does not overwrite a locked field on a re-poll', async () => {
    await initDb();
    await upsertInboxItem(inboxItem('e1', { description: 'Dinner', cost: 60 }));
    await updateInboxItemFields('e1', { description: 'Birthday dinner' });

    await upsertInboxItem(inboxItem('e1', { description: 'Dinner', cost: 80 }));

    const [item] = await getSplitwiseInbox();
    expect(item.description).toBe('Birthday dinner');  // locked
    expect(item.cost).toBe(80);                        // unlocked, refreshed
  });

  test('acceptSplitwiseExpense carries the lock list onto the transaction row', async () => {
    await initDb();
    await upsertInboxItem(inboxItem('e2', { description: 'Dinner' }));
    await updateInboxItemFields('e2', { description: 'Birthday dinner' });
    const [item] = await getSplitwiseInbox();

    await acceptSplitwiseExpense(item, 'food', null);

    // The payer edits upstream; the poll pushes it through updateImportedExpense.
    await updateImportedExpense({ ...item, description: 'Dinner', cost: 90 });

    const rows = await getHistoryTransactions();
    const row = rows.find((r) => r.id === importedTransactionId('e2'));
    expect(row!.merchant_name).toBe('Birthday dinner');  // lock survived acceptance
    expect(row!.amount).toBe(90);                        // unlocked, updated
  });

  // The 'description' lock (above) survives acceptance via applyLocks omitting
  // a SET-clause field on the transactions row. 'my_share' is structurally
  // different: it has no transactions column of its own — it becomes
  // split_decisions.amount_each, via a branch in updateImportedExpense (see
  // INBOX_TO_TX_FIELD's comment in lib/db.web.ts) rather than an omitted field
  // in a shared writable object. That different code path needs its own proof.
  test('acceptSplitwiseExpense carries a locked my_share onto split_decisions.amount_each', async () => {
    await initDb();
    await upsertInboxItem(inboxItem('e3', { my_share: 30 }));
    await updateInboxItemFields('e3', { my_share: 35 });
    const [item] = await getSplitwiseInbox();

    await acceptSplitwiseExpense(item, 'food', null);

    // The payer edits upstream: both my_share and description change, but only
    // my_share is locked.
    await updateImportedExpense({ ...item, my_share: 50, description: 'Birthday dinner' });

    const rows = await getHistoryTransactions();
    const row = rows.find((r) => r.id === importedTransactionId('e3'));
    expect(row!.split?.amount_each).toBe(35);           // locked my_share survived acceptance + update
    expect(row!.merchant_name).toBe('Birthday dinner'); // unlocked field DID update
  });

  it('an accepted expense contributes only the user\'s share to spending', async () => {
    await acceptSplitwiseExpense(item(), 'food', null);
    const rows = await getSpendingRows();
    expect(rows).toHaveLength(1);
    expect(rows[0].amount).toBe(60);
    expect(rows[0].amount_each).toBe(30);
  });

  it('deleteAllTransactions deletes Plaid rows but preserves imported Splitwise rows and their decisions', async () => {
    await upsertTransactions([plaidTx('t1')]);
    await insertSplitDecision(decision('t1'));
    await acceptSplitwiseExpense(item(), 'food', null);
    await deleteAllTransactions();
    expect(await getNewTransactions()).toHaveLength(0);
    expect(await getSplitDecision('t1')).toBeNull();
    const history = await getHistoryTransactions();
    expect(history.map((h) => h.id)).toEqual(['sw:555']);
    expect(history[0].split?.amount_each).toBe(30);
  });
});

describe('updateVacationGroup', () => {
  beforeEach(async () => {
    (globalThis as { indexedDB: IDBFactory }).indexedDB = new IDBFactory(); // fresh DB per test
    resetDbForTests();
    await initDb();
  });

  const roommates = {
    id: 'g1', name: 'Roommates',
    member_ids: ['1', '2', '3'], member_names: ['Me', 'Alice', 'Bob'],
  };

  test('links a group to a vacation that had none', async () => {
    const v = await createVacation({ name: 'Hawaii' });

    await updateVacationGroup(v.id, roommates);

    const [saved] = await getVacations();
    expect(saved.splitwise_group_id).toBe('g1');
    expect(saved.splitwise_group_name).toBe('Roommates');
    expect(saved.splitwise_group_member_ids).toEqual(['1', '2', '3']);
  });

  test('replaces an existing link wholesale', async () => {
    const v = await createVacation({
      name: 'Hawaii',
      splitwise_group_id: 'gOld', splitwise_group_name: 'Old',
      splitwise_group_member_ids: ['9'],
    });

    await updateVacationGroup(v.id, roommates);

    const [saved] = await getVacations();
    expect(saved.splitwise_group_id).toBe('g1');
    expect(saved.splitwise_group_name).toBe('Roommates');
    expect(saved.splitwise_group_member_ids).toEqual(['1', '2', '3']);
  });

  test('null clears all three fields together', async () => {
    const v = await createVacation({
      name: 'Hawaii',
      splitwise_group_id: 'g1', splitwise_group_name: 'Roommates',
      splitwise_group_member_ids: ['1', '2'],
    });

    await updateVacationGroup(v.id, null);

    const [saved] = await getVacations();
    expect(saved.splitwise_group_id).toBeNull();
    expect(saved.splitwise_group_name).toBeNull();
    expect(saved.splitwise_group_member_ids).toBeNull();
  });

  test('leaves the rest of the vacation untouched', async () => {
    const v = await createVacation({ name: 'Hawaii', start_date: '2026-10-01', end_date: '2026-10-08' });

    await updateVacationGroup(v.id, roommates);

    const [saved] = await getVacations();
    expect(saved.name).toBe('Hawaii');
    expect(saved.start_date).toBe('2026-10-01');
    expect(saved.status).toBe(v.status);
  });

  test('is a no-op for an unknown id', async () => {
    await expect(updateVacationGroup('nope', roommates)).resolves.toBeUndefined();
  });
});

describe('revertReviewedAmount', () => {
  beforeEach(() => {
    (globalThis as { indexedDB: IDBFactory }).indexedDB = new IDBFactory(); // fresh DB per test
    resetDbForTests(); // drop the handle onto the previous factory
  });

  // Builds a split row that Plaid re-posted at a higher amount, which is the
  // exact state rekeyTransaction leaves behind for an amount_changed review.
  async function amountChangedRow() {
    await upsertTransactions([plaidTx('p1', { amount: 42.1 })]);
    await insertSplitDecision({
      id: 'd1', transaction_id: 'p1', splitwise_expense_id: 'e1',
      friend_ids: ['f1'], friend_names: ['Alice'], amount_each: 21.05,
      created_at: '2026-07-01T00:00:00.000Z',
    });
    await updateTransactionStatus('p1', 'split');
    await rekeyTransaction('p1', plaidTx('p1', { amount: 47.85 }));
  }

  test('restores the previous amount and clears both review columns', async () => {
    await amountChangedRow();

    await revertReviewedAmount(['p1']);

    const [row] = await getTransactionsByIds(['p1']);
    expect(row.amount).toBe(42.1);
    expect(row.review_reason).toBeNull();
    expect(row.amount_changed_from).toBeNull();
  });

  test('locks amount so a later Plaid sync cannot re-raise it', async () => {
    await amountChangedRow();

    await revertReviewedAmount(['p1']);

    const [row] = await getTransactionsByIds(['p1']);
    expect(row.edited_fields).toEqual(['amount']);
  });

  test('leaves a reversed row untouched', async () => {
    await upsertTransactions([plaidTx('p1', { amount: 20 })]);
    await insertSplitDecision({
      id: 'd1', transaction_id: 'p1', splitwise_expense_id: 'e1',
      friend_ids: ['f1'], friend_names: ['Alice'], amount_each: 10,
      created_at: '2026-07-01T00:00:00.000Z',
    });
    await updateTransactionStatus('p1', 'split');
    await markTransactionsReversed(['p1']);

    await revertReviewedAmount(['p1']);

    const [row] = await getTransactionsByIds(['p1']);
    expect(row.review_reason).toBe('reversed');
    expect(row.amount).toBe(20);
  });

  test('is a no-op for an empty list and for unknown ids', async () => {
    await expect(revertReviewedAmount([])).resolves.toBeUndefined();
    await expect(revertReviewedAmount(['nope'])).resolves.toBeUndefined();
  });

  test('unions the amount lock with locks the user already had', async () => {
    await upsertTransactions([plaidTx('p1', { amount: 42.1 })]);
    await updateTransactionFields('p1', { merchant_name: 'My Cafe' });
    await insertSplitDecision({
      id: 'd1', transaction_id: 'p1', splitwise_expense_id: 'e1',
      friend_ids: ['f1'], friend_names: ['Alice'], amount_each: 21.05,
      created_at: '2026-07-01T00:00:00.000Z',
    });
    await updateTransactionStatus('p1', 'split');
    await rekeyTransaction('p1', plaidTx('p1', { amount: 47.85 }));

    await revertReviewedAmount(['p1']);

    const [row] = await getTransactionsByIds(['p1']);
    expect(row.edited_fields).toEqual(['amount', 'merchant_name']);
  });
});

test('a rupee split keeps its receipt fields through commit, rekey, history and review (web)', async () => {
  globalThis.indexedDB = new IDBFactory();
  resetDbForTests();
  await upsertTransactions([plaidTx('pend', { amount: 18.42, pending: true })]);
  const fx = {
    receipt_currency: 'INR', receipt_total: 1663, receipt_share: 631.08, charged_amount: 18.42,
    fx_rate: 1842 / 166300, reference_fx_rate: 0.010833, reference_fx_date: '2026-12-18',
  };
  await persistCombinedSplit([decision('pend', { amount_each: 6.99, ...fx })]);
  await rekeyTransaction('pend', plaidTx('posted', { amount: 18.6, pending_transaction_id: 'pend' }));

  const receipt = { currency: 'INR', total: 1663, my_share: 631.08 };
  expect(await getSplitDecision('posted')).toMatchObject(fx);
  expect(await getHistoryTransactions()).toEqual([expect.objectContaining({ id: 'posted', amount: 18.6, receipt })]);
  expect(await getReviewTransactions()).toEqual([expect.objectContaining({ amount_changed_from: 18.42, receipt })]);
});
