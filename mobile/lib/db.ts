// mobile/lib/db.ts
import * as SQLite from 'expo-sqlite';
import { Transaction, PlaidTransaction, SplitDecision, TransactionStatus, HistoryItem, ReviewItem, ReviewReason, RekeyResult, SplitwiseInboxItem, SplitwiseFriend, SplitwiseGroup, PendingOp } from '@/lib/types';
import { Vacation, CreateVacationInput, VacationStatus } from '@/lib/types';
import { generateId } from '@/lib/id';
import { todayLocal } from '@/lib/date';
import { VacationConflictError, BucketLockedError } from '@/lib/vacationErrors';
import { Bucket, BucketSource, resolveBucket, normalizeMerchant } from '@/lib/buckets';
import { SpendRow } from '@/lib/spend';
import { applyLocks, addLocks, parseLocks, serializeLocks, removeLocks } from '@/lib/editLocks';
import { collapseOps } from '@/lib/splitwiseQueue';
import { receiptFieldsOf } from '@/lib/fx';

let _db: SQLite.SQLiteDatabase | null = null;
let _opening: Promise<SQLite.SQLiteDatabase> | null = null;

/**
 * The open database, opening it on first use.
 *
 * Callers must not have to sequence themselves behind initDb(). React runs
 * effects child-first, so a route's mount effect queries the database *before*
 * the root layout's effect has had a chance to open it — the module owns its
 * own readiness instead. Concurrent callers share one in-flight open.
 */
async function dbReady(): Promise<SQLite.SQLiteDatabase> {
  if (_db) return _db;
  if (!_opening) {
    // Cleared on failure so a later call can retry rather than replaying a
    // rejected promise forever.
    _opening = openDatabase().catch((e) => {
      _opening = null;
      throw e;
    });
  }
  _db = await _opening;
  return _db;
}

/** Opens (and migrates) the database. Idempotent — safe to call repeatedly. */
export async function initDb(): Promise<void> {
  await dbReady();
}

/** Drops the cached handle so the next call reopens. Tests only. */
export function resetDbForTests(): void {
  _db = null;
  _opening = null;
}

// The handle is local until every migration has run, so a concurrent caller
// awaiting dbReady() can never be handed a half-migrated database.
async function openDatabase(): Promise<SQLite.SQLiteDatabase> {
  const d = await SQLite.openDatabaseAsync('spliteasy.db');
  await d.execAsync('PRAGMA journal_mode = WAL;');
  const row = await d.getFirstAsync<{ user_version: number }>('PRAGMA user_version');
  const version = row?.user_version ?? 0;
  if (version < 1) {
    await d.execAsync(`
      CREATE TABLE IF NOT EXISTS transactions (
        id TEXT PRIMARY KEY,
        merchant_name TEXT,
        amount REAL,
        currency TEXT DEFAULT 'USD',
        date TEXT,
        status TEXT DEFAULT 'new',
        pending INTEGER DEFAULT 0,
        created_at TEXT
      );
      CREATE TABLE IF NOT EXISTS split_decisions (
        id TEXT PRIMARY KEY,
        transaction_id TEXT UNIQUE REFERENCES transactions(id) ON DELETE CASCADE,
        splitwise_expense_id TEXT,
        friend_ids TEXT,
        friend_names TEXT,
        amount_each REAL,
        created_at TEXT,
        description TEXT
      );
    `);
  }
  if (version >= 1 && version < 2) {
    await d.execAsync(`ALTER TABLE transactions ADD COLUMN pending INTEGER DEFAULT 0;`);
  }
  if (version >= 1 && version < 3) {
    await d.execAsync(`ALTER TABLE split_decisions ADD COLUMN description TEXT;`);
  }
  if (version < 4) {
    await d.execAsync(`
      CREATE TABLE IF NOT EXISTS vacations (
        id TEXT PRIMARY KEY,
        name TEXT,
        start_date TEXT,
        end_date TEXT,
        status TEXT DEFAULT 'draft',
        splitwise_group_id TEXT,
        splitwise_group_name TEXT,
        splitwise_group_member_ids TEXT,
        created_at TEXT,
        started_at TEXT,
        ended_at TEXT
      );
    `);
    // Unlike `pending`/`description` above, vacation_id is NOT in the base
    // `version < 1` CREATE TABLE for transactions — so, unlike those columns,
    // this ALTER must run ungated (not `version >= 1 && ...`) so a brand-new
    // install (version 0) gets the column too. If a future migration ever
    // adds vacation_id to the base CREATE TABLE, this ALTER must move behind
    // a `version >= 1` guard or it will fail with "duplicate column name" on
    // fresh installs.
    await d.execAsync(`ALTER TABLE transactions ADD COLUMN vacation_id TEXT REFERENCES vacations(id);`);
  }
  if (version < 5) {
    // Same rationale as vacation_id above: review_reason/amount_changed_from
    // are not in the base `version < 1` CREATE TABLE, so these ALTERs must
    // run ungated so a fresh install (version 0) gets the columns too.
    await d.execAsync(`ALTER TABLE transactions ADD COLUMN review_reason TEXT;`);
    await d.execAsync(`ALTER TABLE transactions ADD COLUMN amount_changed_from REAL;`);
  }
  if (version < 6) {
    // Same rationale as vacation_id above: these columns are not in the base
    // `version < 1` CREATE TABLE, so these ALTERs must run ungated so a fresh
    // install (version 0) gets them too.
    await d.execAsync(`ALTER TABLE transactions ADD COLUMN bucket TEXT;`);
    await d.execAsync(`ALTER TABLE transactions ADD COLUMN bucket_source TEXT;`);
    await d.execAsync(`ALTER TABLE transactions ADD COLUMN plaid_category TEXT;`);
    await d.execAsync(`
      CREATE TABLE IF NOT EXISTS merchant_buckets (
        merchant_key TEXT PRIMARY KEY,
        bucket       TEXT NOT NULL,
        updated_at   TEXT NOT NULL
      );
    `);
  }
  if (version < 7) {
    // Same rationale as vacation_id above: these columns are not in the base
    // `version < 1` CREATE TABLE, so these ALTERs must run ungated so a fresh
    // install (version 0) gets them too.
    await d.execAsync(`ALTER TABLE transactions ADD COLUMN source TEXT;`);
    await d.execAsync(`ALTER TABLE transactions ADD COLUMN payer_name TEXT;`);
    await d.execAsync(`
      CREATE TABLE IF NOT EXISTS splitwise_inbox (
        expense_id   TEXT PRIMARY KEY,
        description  TEXT NOT NULL,
        cost         REAL NOT NULL,
        currency     TEXT NOT NULL,
        date         TEXT NOT NULL,
        payer_name   TEXT NOT NULL,
        my_share     REAL NOT NULL,
        participants TEXT NOT NULL,
        group_id     TEXT,
        state        TEXT NOT NULL,
        fetched_at   TEXT NOT NULL
      );
    `);
  }
  if (version < 8) {
    // Ungated for the same reason as vacation_id above: edited_fields is not in
    // the base `version < 1` CREATE TABLE, so a fresh install (version 0) must
    // receive it here too.
    await d.execAsync(`ALTER TABLE transactions ADD COLUMN edited_fields TEXT;`);
    await d.execAsync(`ALTER TABLE splitwise_inbox ADD COLUMN edited_fields TEXT;`);
  }
  if (version < 9) {
    // Ungated for the same reason as vacation_id above: these tables are not in
    // the base `version < 1` CREATE TABLE, so a fresh install (version 0) must
    // receive them here too.
    await d.execAsync(`
      CREATE TABLE IF NOT EXISTS splitwise_friends (
        id           TEXT PRIMARY KEY,
        display_name TEXT NOT NULL,
        avatar_url   TEXT,
        cached_at    TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS splitwise_groups (
        id           TEXT PRIMARY KEY,
        name         TEXT NOT NULL,
        member_ids   TEXT NOT NULL,
        member_names TEXT NOT NULL,
        cached_at    TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS pending_splitwise_ops (
        id             TEXT PRIMARY KEY,
        op_type        TEXT NOT NULL,
        transaction_id TEXT,
        expense_id     TEXT,
        payload        TEXT NOT NULL,
        attempts       INTEGER NOT NULL DEFAULT 0,
        last_error     TEXT,
        created_at     TEXT NOT NULL
      );
    `);
  }
  if (version < 10) {
    // Rupee receipts on a dollar card. Ungated for the same reason as
    // vacation_id above: not in the base CREATE TABLE. All NULL for every
    // split whose receipt and charge share a currency.
    await d.execAsync(`ALTER TABLE split_decisions ADD COLUMN receipt_currency TEXT;`);
    await d.execAsync(`ALTER TABLE split_decisions ADD COLUMN receipt_total REAL;`);
    await d.execAsync(`ALTER TABLE split_decisions ADD COLUMN receipt_share REAL;`);
    await d.execAsync(`ALTER TABLE split_decisions ADD COLUMN charged_amount REAL;`);
    await d.execAsync(`ALTER TABLE split_decisions ADD COLUMN fx_rate REAL;`);
    await d.execAsync(`ALTER TABLE split_decisions ADD COLUMN reference_fx_rate REAL;`);
    await d.execAsync(`ALTER TABLE split_decisions ADD COLUMN reference_fx_date TEXT;`);
  }
  // Only stamp when a migration actually ran, to avoid a file-header write on
  // every cold start. Keep the literal in sync with the highest block above:
  // when adding a `version < N` block, bump this to N.
  if (version < 10) {
    await d.execAsync(`PRAGMA user_version = 10;`);
  }
  return d;
}

export async function getNewTransactions(): Promise<Transaction[]> {
  const rows = await (await dbReady()).getAllAsync<Omit<Transaction, 'pending'> & { pending: number }>(
    `SELECT * FROM transactions WHERE status = 'new' AND vacation_id IS NULL ORDER BY date DESC`,
    []
  );
  return rows.map((r) => ({ ...r, pending: r.pending === 1, edited_fields: parseLocks(r.edited_fields) }));
}

export async function getTransactionsByIds(ids: string[]): Promise<Transaction[]> {
  if (ids.length === 0) return [];
  const placeholders = ids.map(() => '?').join(',');
  const rows = await (await dbReady()).getAllAsync<Omit<Transaction, 'pending'> & { pending: number }>(
    `SELECT * FROM transactions WHERE id IN (${placeholders})`,
    ids
  );
  return rows.map((r) => ({ ...r, pending: r.pending === 1, edited_fields: parseLocks(r.edited_fields) }));
}

type ReceiptColumns = Pick<SplitDecision, 'receipt_currency' | 'receipt_total' | 'receipt_share'>;

type HistoryRow = Transaction & {
  splitwise_expense_id: string | null;
  description: string | null;
  friend_names: string | null;
  amount_each: number | null;
} & ReceiptColumns;

function groupHistoryRows(rows: HistoryRow[]): HistoryItem[] {
  const items: HistoryItem[] = [];
  const groups = new Map<string, HistoryItem & { _txIds: string[] }>();

  for (const r of rows) {
    const title = r.description ?? r.merchant_name;
    if (r.status === 'split' && r.splitwise_expense_id) {
      const key = r.splitwise_expense_id;
      const existing = groups.get(key);
      if (existing) {
        existing.amount += r.amount;
        existing._txIds.push(r.id);
      } else {
        const item: HistoryItem & { _txIds: string[] } = {
          id: r.id,
          merchant_name: title,
          amount: r.amount,
          currency: r.currency,
          date: r.date,
          status: 'split',
          split: {
            friend_names: r.friend_names ? JSON.parse(r.friend_names) : [],
            amount_each: r.amount_each ?? 0,
          },
          ...receiptFieldsOf(r),
          bucket: r.bucket ?? null,
          vacation_id: r.vacation_id ?? null,
          source: r.source ?? 'plaid',
          payer_name: r.payer_name ?? null,
          _txIds: [r.id],
        };
        groups.set(key, item);
        items.push(item);
      }
    } else {
      items.push({
        id: r.id,
        merchant_name: title,
        amount: r.amount,
        currency: r.currency,
        date: r.date,
        status: r.status,
        ...(r.status === 'split' && r.friend_names
          ? { split: { friend_names: JSON.parse(r.friend_names), amount_each: r.amount_each ?? 0 }, ...receiptFieldsOf(r) }
          : {}),
        bucket: r.bucket ?? null,
        vacation_id: r.vacation_id ?? null,
        source: r.source ?? 'plaid',
        payer_name: r.payer_name ?? null,
      });
    }
  }

  for (const [expenseId, g] of groups.entries()) {
    if (g._txIds.length > 1) {
      g.combined = { expense_id: expenseId, transaction_ids: g._txIds, count: g._txIds.length };
      g.id = expenseId;
    }
    delete (g as { _txIds?: string[] })._txIds;
  }

  return items;
}

export async function getHistoryTransactions(): Promise<HistoryItem[]> {
  const rows = await (await dbReady()).getAllAsync<HistoryRow>(
    `SELECT t.*, s.splitwise_expense_id, s.description, s.friend_names, s.amount_each,
            s.receipt_currency, s.receipt_total, s.receipt_share
     FROM transactions t
     LEFT JOIN split_decisions s ON s.transaction_id = t.id
     WHERE t.status IN ('split','skipped')
     ORDER BY t.date DESC`,
    []
  );
  return groupHistoryRows(rows);
}

type ReviewRow = Transaction & {
  splitwise_expense_id: string | null;
  friend_names: string | null;
  amount_each: number | null;
} & ReceiptColumns;

// null + null stays null (nothing to show); otherwise nulls contribute 0, so
// a combined split where only some members changed amount still sums correctly.
function addNullable(a: number | null, b: number | null): number | null {
  if (a === null && b === null) return null;
  return (a ?? 0) + (b ?? 0);
}

// Groups review-eligible rows by shared Splitwise expense id, exactly as
// groupHistoryRows does for history — one row per expense, amounts summed.
//
// A row may be an unflagged sibling of a flagged member (see the widened
// query in getReviewTransactions): it contributes its own `amount` to BOTH
// the group's `amount` and `amount_changed_from`, since it never changed and
// must not move the ratio Accept scales friend shares by. `transaction_ids`
// keeps its old meaning — flagged members only, the ones whose review is
// being resolved — while `member_transaction_ids` carries every member so
// Accept can act on (and Reject/Edit can load) the whole expense.
function groupReviewRows(rows: ReviewRow[]): ReviewItem[] {
  const items: ReviewItem[] = [];
  const groups = new Map<string, ReviewItem>();

  for (const r of rows) {
    const flagged = r.review_reason != null;
    const key = r.splitwise_expense_id ?? r.id;
    const existing = groups.get(key);
    if (existing) {
      existing.amount += r.amount;
      existing.amount_changed_from = addNullable(
        existing.amount_changed_from,
        flagged ? (r.amount_changed_from ?? null) : r.amount
      );
      existing.member_transaction_ids.push(r.id);
      if (flagged) {
        existing.transaction_ids.push(r.id);
        // Mixed reasons across members of one expense: 'reversed' wins. A
        // stranded Splitwise expense needs deleting, which outranks (and
        // would otherwise be hidden behind) a mere amount change on a
        // sibling member.
        if (r.review_reason === 'reversed') existing.reason = 'reversed';
      }
    } else {
      const item: ReviewItem = {
        id: r.id,
        merchant_name: r.merchant_name,
        amount: r.amount,
        amount_changed_from: flagged ? (r.amount_changed_from ?? null) : r.amount,
        currency: r.currency,
        date: r.date,
        reason: (r.review_reason as ReviewReason) ?? 'amount_changed',
        split: {
          friend_names: r.friend_names ? JSON.parse(r.friend_names) : [],
          amount_each: r.amount_each ?? 0,
        },
        ...receiptFieldsOf(r),
        splitwise_expense_id: r.splitwise_expense_id,
        expense_id: r.splitwise_expense_id ?? r.id,
        transaction_ids: flagged ? [r.id] : [],
        member_transaction_ids: [r.id],
      };
      groups.set(key, item);
      items.push(item);
    }
  }

  // A group with no flagged member can't happen given the query above (every
  // group either starts from a flagged row or is pulled in by one), but drop
  // it defensively rather than ever surfacing a meaningless review row.
  const result = items.filter((item) => item.transaction_ids.length > 0);

  for (const item of result) {
    if (item.member_transaction_ids.length > 1) item.id = item.expense_id;
  }

  return result;
}

export async function getReviewTransactions(): Promise<ReviewItem[]> {
  // Widened beyond `review_reason IS NOT NULL`: when any member of a
  // Splitwise expense is flagged, every split row sharing that expense id is
  // pulled in too, flagged or not. Without this, groupReviewRows only ever
  // sees the flagged rows, and a combined split's total is understated by
  // whatever its unflagged siblings are still worth (see Critical 1).
  const rows = await (await dbReady()).getAllAsync<ReviewRow>(
    `SELECT t.*, s.splitwise_expense_id, s.friend_names, s.amount_each,
            s.receipt_currency, s.receipt_total, s.receipt_share
     FROM transactions t
     LEFT JOIN split_decisions s ON s.transaction_id = t.id
     WHERE t.review_reason IS NOT NULL
        OR (t.status = 'split' AND s.splitwise_expense_id IS NOT NULL AND s.splitwise_expense_id IN (
             SELECT s2.splitwise_expense_id
             FROM transactions t2
             JOIN split_decisions s2 ON s2.transaction_id = t2.id
             WHERE t2.review_reason IS NOT NULL AND s2.splitwise_expense_id IS NOT NULL))
     ORDER BY t.date DESC`,
    []
  );
  return groupReviewRows(rows);
}

export async function clearReview(transactionIds: string[]): Promise<void> {
  if (transactionIds.length === 0) return;
  const placeholders = transactionIds.map(() => '?').join(',');
  await (await dbReady()).runAsync(
    `UPDATE transactions SET review_reason = NULL, amount_changed_from = NULL WHERE id IN (${placeholders})`,
    transactionIds
  );
}

/**
 * Undo an amount_changed review by restoring the pre-posting amount.
 *
 * Locks `amount` so a later `rekeyTransaction` call against the SAME id (see
 * that function's comment for the pending→posted case where Plaid's id never
 * changes) can't silently re-apply the posted amount and re-raise this same
 * review. An ordinary Plaid sync of a 'split' row is already blocked by
 * upsertTransactions' `WHERE status = 'new'` gate — that status gate, not
 * this lock, is what protects a split row in the everyday path. The lock
 * exists for the one code path the status gate doesn't cover.
 *
 * Guarded on review_reason = 'amount_changed'. A reversed row has a NULL
 * amount_changed_from, so reverting it would blank the amount entirely.
 *
 * Wrapped in one transaction so a combined group can't end up half-reverted.
 */
export async function revertReviewedAmount(transactionIds: string[]): Promise<void> {
  if (transactionIds.length === 0) return;
  const d = await dbReady();
  await d.withTransactionAsync(async () => {
    for (const id of transactionIds) {
      const row = await d.getFirstAsync<{ amount_changed_from: number | null; edited_fields: string | null }>(
        `SELECT amount_changed_from, edited_fields FROM transactions
         WHERE id = ? AND review_reason = 'amount_changed' AND amount_changed_from IS NOT NULL`,
        [id]
      );
      if (!row || row.amount_changed_from === null) continue;
      await d.runAsync(
        `UPDATE transactions
         SET amount = ?, review_reason = NULL, amount_changed_from = NULL, edited_fields = ?
         WHERE id = ?`,
        [row.amount_changed_from, addLocks(row.edited_fields, ['amount']), id]
      );
    }
  });
}

export async function getVacationPendingTransactions(vacationId: string): Promise<Transaction[]> {
  const rows = await (await dbReady()).getAllAsync<Omit<Transaction, 'pending'> & { pending: number }>(
    `SELECT * FROM transactions WHERE status = 'new' AND vacation_id = ? ORDER BY date DESC`,
    [vacationId]
  );
  return rows.map((r) => ({ ...r, pending: r.pending === 1 }));
}

export async function getVacationHistory(vacationId: string): Promise<HistoryItem[]> {
  const rows = await (await dbReady()).getAllAsync<HistoryRow>(
    `SELECT t.*, s.splitwise_expense_id, s.description, s.friend_names, s.amount_each,
            s.receipt_currency, s.receipt_total, s.receipt_share
     FROM transactions t
     LEFT JOIN split_decisions s ON s.transaction_id = t.id
     WHERE t.status IN ('split','skipped') AND t.vacation_id = ?
     ORDER BY t.date DESC`,
    [vacationId]
  );
  return groupHistoryRows(rows);
}

export async function assignTransactionsToVacation(vacationId: string, transactionIds: string[]): Promise<void> {
  if (transactionIds.length === 0) return;
  const placeholders = transactionIds.map(() => '?').join(',');
  await (await dbReady()).runAsync(
    `UPDATE transactions SET vacation_id = ? WHERE id IN (${placeholders}) AND status = 'new' AND vacation_id IS NULL`,
    [vacationId, ...transactionIds]
  );
}

export async function removeTransactionFromVacation(transactionId: string): Promise<void> {
  await (await dbReady()).runAsync(
    `UPDATE transactions SET vacation_id = NULL WHERE id = ? AND status = 'new'`,
    [transactionId]
  );
}

export async function reconcileVacationStatuses(): Promise<void> {
  // `today` is the device's local calendar date, so a vacation starts and ends
  // at the user's midnight rather than UTC's (see lib/date.ts). `now` is an
  // instant and stays UTC.
  const today = todayLocal();
  const now = new Date().toISOString();
  await (await dbReady()).withTransactionAsync(async () => {
    // 1. A draft whose entire window has already elapsed (past start AND
    //    past end) goes straight to 'ended' — it never needs the single
    //    active slot at all.
    await (await dbReady()).runAsync(
      `UPDATE vacations SET status = 'ended', ended_at = ?
       WHERE status = 'draft' AND start_date IS NOT NULL AND start_date <= ?
         AND end_date IS NOT NULL AND end_date < ?`,
      [now, today, today]
    );
    // 2. End any already-active vacation whose end date has passed —
    //    BEFORE attempting to activate a new draft, so a same-day handoff
    //    between two dated vacations (e.g. A ends 08-10, B starts 08-11)
    //    frees the active slot within this same reconcile call instead of
    //    stranding B in 'draft' for one extra cycle.
    await (await dbReady()).runAsync(
      `UPDATE vacations SET status = 'ended', ended_at = ?
       WHERE status = 'active' AND end_date IS NOT NULL AND end_date < ?`,
      [now, today]
    );
    // 3. Activate at most one remaining due draft (earliest start_date
    //    first). SQLite's UPDATE evaluates its WHERE against the pre-update
    //    snapshot for every candidate row before writing any of them, so a
    //    plain `NOT EXISTS (... status = 'active')` guard alone would let
    //    two simultaneously-due drafts both flip to 'active' in one
    //    statement; the `id = (SELECT ... LIMIT 1)` clause caps that to one
    //    row. Phase 1 already removed any fully-elapsed draft from
    //    consideration here, and phase 2 already ended any expired active
    //    vacation, so this statement's NOT EXISTS check sees an up-to-date
    //    picture within this same transaction.
    await (await dbReady()).runAsync(
      `UPDATE vacations SET status = 'active', started_at = ?
       WHERE status = 'draft' AND start_date IS NOT NULL AND start_date <= ?
         AND NOT EXISTS (SELECT 1 FROM vacations v2 WHERE v2.status = 'active')
         AND id = (
           SELECT id FROM vacations
           WHERE status = 'draft' AND start_date IS NOT NULL AND start_date <= ?
           ORDER BY start_date ASC, id ASC LIMIT 1
         )`,
      [now, today, today]
    );
  });
}

export async function upsertTransactions(txs: PlaidTransaction[], activeVacationId: string | null = null): Promise<void> {
  const d = await dbReady();
  const now = new Date().toISOString();
  for (const tx of txs) {
    const name = tx.merchant_name ?? tx.name;
    const currency = tx.iso_currency_code ?? 'USD';
    const pending = tx.pending ? 1 : 0;
    const category = tx.personal_finance_category?.detailed ?? null;
    // INSERT OR IGNORE preserves status/vacation_id for already-split/skipped
    // rows — and, since 'excluded' is just another status, keeps a soft-deleted
    // row soft-deleted instead of resurrecting it.
    await d.runAsync(
      `INSERT OR IGNORE INTO transactions (id, merchant_name, amount, currency, date, status, pending, created_at, vacation_id, plaid_category)
       VALUES (?, ?, ?, ?, ?, 'new', ?, ?, ?, ?)`,
      [tx.transaction_id, name, tx.amount, currency, tx.date, pending, now, activeVacationId, category]
    );
    const existing = await d.getFirstAsync<{ edited_fields: string | null }>(
      `SELECT edited_fields FROM transactions WHERE id = ?`,
      [tx.transaction_id]
    );
    // Only user-editable fields are lockable. pending and plaid_category are
    // Plaid's alone and are always written.
    const writable = applyLocks(
      { merchant_name: name, amount: tx.amount, date: tx.date },
      existing?.edited_fields
    );
    // Column names come from the object literal above, never from user input,
    // so interpolating them into the SET clause cannot inject.
    const assignments = [
      ...Object.keys(writable).map((col) => `${col} = ?`),
      'pending = ?',
      'plaid_category = ?',
    ];
    // UPDATE only if still 'new' (don't overwrite user decisions)
    await d.runAsync(
      `UPDATE transactions SET ${assignments.join(', ')}
       WHERE id = ? AND status = 'new'`,
      [...Object.values(writable), pending, category, tx.transaction_id]
    );
  }
}

/** Every learned merchant → bucket override, keyed by normalized merchant name. */
export async function getMerchantBuckets(): Promise<Record<string, Bucket>> {
  const rows = await (await dbReady()).getAllAsync<{ merchant_key: string; bucket: Bucket }>(
    `SELECT merchant_key, bucket FROM merchant_buckets`,
    []
  );
  return Object.fromEntries(rows.map((r) => [r.merchant_key, r.bucket]));
}

/** Remember that this merchant belongs in this bucket, for future transactions. */
export async function setMerchantBucket(merchantKey: string, bucket: Bucket): Promise<void> {
  if (!merchantKey) return;
  await (await dbReady()).runAsync(
    `INSERT INTO merchant_buckets (merchant_key, bucket, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(merchant_key) DO UPDATE SET bucket = excluded.bucket, updated_at = excluded.updated_at`,
    [merchantKey, bucket, new Date().toISOString()]
  );
}

export async function deleteTransactionsByPlaidIds(ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  const placeholders = ids.map(() => '?').join(',');
  // Native never enables `PRAGMA foreign_keys`, so the ON DELETE CASCADE on
  // split_decisions.transaction_id is inert — delete explicitly, mirroring
  // db.web.ts's explicit DECISION_STORE delete.
  await (await dbReady()).runAsync(
    `DELETE FROM split_decisions WHERE transaction_id IN (${placeholders})`,
    ids
  );
  await (await dbReady()).runAsync(
    `DELETE FROM transactions WHERE id IN (${placeholders})`,
    ids
  );
}

// Resolve and write the bucket for rows being committed. Called from
// updateTransactionStatus, which every commit path funnels through — including
// persistCombinedSplit, which calls it per member inside its own transaction.
async function materializeBuckets(ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  const d = await dbReady();
  const memory = await getMerchantBuckets();
  const placeholders = ids.map(() => '?').join(',');
  const rows = await d.getAllAsync<{
    id: string; merchant_name: string; plaid_category: string | null;
    bucket: Bucket | null; bucket_source: BucketSource | null; vacation_id: string | null;
  }>(
    `SELECT id, merchant_name, plaid_category, bucket, bucket_source, vacation_id
     FROM transactions WHERE id IN (${placeholders})`,
    ids
  );
  for (const r of rows) {
    const { bucket, source } = resolveBucket(r, memory);
    // resolveBucket's rule 2 always reports 'manual' for a row that already
    // carries a bucket, since it can't distinguish an earlier auto-guess from
    // a real user choice. When the bucket itself hasn't changed, keep the
    // existing source instead of silently promoting 'auto' to 'manual' —
    // otherwise re-committing an already-bucketed row (e.g. splitting a
    // transaction that was already skipped) would make the revert-to-'new'
    // path treat a stale guess as a deliberate choice and stop clearing it.
    const nextSource = r.bucket === bucket && r.bucket_source ? r.bucket_source : source;
    await d.runAsync(
      `UPDATE transactions SET bucket = ?, bucket_source = ? WHERE id = ?`,
      [bucket, nextSource, r.id]
    );
  }
}

export async function updateTransactionStatus(id: string, status: TransactionStatus): Promise<void> {
  const d = await dbReady();
  await d.runAsync(`UPDATE transactions SET status = ? WHERE id = ?`, [status, id]);
  if (status === 'split' || status === 'skipped') {
    await materializeBuckets([id]);
  } else {
    // Back to 'new': drop any bucket that wasn't the user's own choice, so
    // it re-resolves against current merchant memory (or the current
    // vacation_id) if it is committed again. Only 'manual' survives — an
    // 'auto' guess should re-resolve, and a 'vacation' bucket must not
    // outlive the vacation_id that produced it (removeTransactionFromVacation
    // nulls vacation_id without touching bucket, so a row that keeps a
    // 'vacation' bucket here would be stranded in Travel forever). Written
    // as `!= 'manual'` rather than `= 'auto' OR = 'vacation'` so any future
    // BucketSource still clears by default; NULL <> 'manual' is NULL (not
    // true) in SQL, so the explicit `bucket_source IS NULL` arm is required
    // or a row with no source yet would be skipped.
    await d.runAsync(
      `UPDATE transactions SET bucket = NULL, bucket_source = NULL
       WHERE id = ? AND (bucket_source IS NULL OR bucket_source != 'manual')`,
      [id]
    );
  }
}

/** Fields a user may edit on a transaction row. */
export interface TransactionFieldPatch {
  merchant_name?: string;
  amount?: number;
  date?: string;
}

/**
 * Apply a user's hand edit and lock the fields it touched.
 *
 * Gated on status='new': a 'split' row has a live Splitwise expense that this
 * would silently desync, and an 'excluded' row is soft-deleted. Both are out of
 * scope by design, and the guard lives in SQL so no caller can forget it.
 */
export async function updateTransactionFields(
  id: string,
  patch: TransactionFieldPatch
): Promise<void> {
  const keys = Object.keys(patch) as (keyof TransactionFieldPatch)[];
  if (keys.length === 0) return;
  const d = await dbReady();
  const row = await d.getFirstAsync<{ edited_fields: string | null }>(
    `SELECT edited_fields FROM transactions WHERE id = ? AND status = 'new'`,
    [id]
  );
  if (!row) return;
  const assignments = [...keys.map((col) => `${col} = ?`), 'edited_fields = ?'];
  await d.runAsync(
    `UPDATE transactions SET ${assignments.join(', ')} WHERE id = ? AND status = 'new'`,
    [...keys.map((k) => patch[k] as string | number), addLocks(row.edited_fields, keys), id]
  );
}

/**
 * Soft-delete a transaction.
 *
 * Deliberately NOT routed through updateTransactionStatus(), whose
 * materializeBuckets() would resolve and write a bucket for the row on its way
 * out — an excluded row must not acquire spending data.
 *
 * The row survives so that upsertTransactions' `WHERE status = 'new'` guard
 * keeps a later Plaid sync from resurrecting it. That is why this feature needs
 * no tombstone table.
 */
export async function excludeTransaction(id: string): Promise<void> {
  await (await dbReady()).runAsync(
    `UPDATE transactions SET status = 'excluded' WHERE id = ? AND status = 'new'`,
    [id]
  );
}

export async function restoreTransaction(id: string): Promise<void> {
  await (await dbReady()).runAsync(
    `UPDATE transactions SET status = 'new' WHERE id = ? AND status = 'excluded'`,
    [id]
  );
}

/** Excluded rows, shaped like history rows so the History list can render them. */
export async function getExcludedTransactions(): Promise<HistoryItem[]> {
  const rows = await (await dbReady()).getAllAsync<HistoryRow>(
    `SELECT t.*, s.splitwise_expense_id, s.description, s.friend_names, s.amount_each,
            s.receipt_currency, s.receipt_total, s.receipt_share
     FROM transactions t
     LEFT JOIN split_decisions s ON s.transaction_id = t.id
     WHERE t.status = 'excluded'
     ORDER BY t.date DESC`,
    []
  );
  return groupHistoryRows(rows);
}

/**
 * Move a transaction to a bucket by hand, and remember the merchant for next
 * time. Forward-only: transactions already committed under the old bucket are
 * left alone, so a month the user has already reviewed keeps its numbers.
 */
export async function setTransactionBucket(id: string, bucket: Bucket): Promise<void> {
  const d = await dbReady();
  const row = await d.getFirstAsync<{ merchant_name: string; vacation_id: string | null }>(
    `SELECT merchant_name, vacation_id FROM transactions WHERE id = ?`,
    [id]
  );
  if (!row) return;
  if (row.vacation_id) throw new BucketLockedError();

  await d.runAsync(
    `UPDATE transactions SET bucket = ?, bucket_source = 'manual' WHERE id = ?`,
    [bucket, id]
  );
  await setMerchantBucket(normalizeMerchant(row.merchant_name), bucket);
}

export interface ManualTransactionInput {
  merchant_name: string;
  amount: number;
  date: string;          // "YYYY-MM-DD", device-local (see lib/date.ts)
  currency?: string;
  bucket?: Bucket | null;
}

/**
 * Record spending that never passed through a linked account — cash, or a card
 * the app does not know about.
 *
 * The row is deliberately ordinary: status 'new', not pending, no
 * plaid_category. That is what lets the entire existing split flow, the
 * spending tracker and vacation assignment work on it with no special case.
 *
 * bucket is left NULL unless the caller supplies one, matching the rule that a
 * bucket is written when a transaction is committed by a skip or a split.
 */
export async function createManualTransaction(input: ManualTransactionInput): Promise<string> {
  const id = generateId('mn');
  await (await dbReady()).runAsync(
    `INSERT INTO transactions
       (id, merchant_name, amount, currency, date, status, pending, created_at,
        vacation_id, bucket, bucket_source, plaid_category, source, payer_name, edited_fields)
     VALUES (?, ?, ?, ?, ?, 'new', 0, ?, NULL, ?, ?, NULL, 'manual', NULL, NULL)`,
    [
      id, input.merchant_name, input.amount, input.currency ?? 'USD', input.date,
      new Date().toISOString(), input.bucket ?? null, input.bucket ? 'manual' : null,
    ]
  );
  return id;
}

// Rekey a pending transaction's row to the id Plaid assigns once it posts.
// Plaid's transaction_id is NOT stable across the pending → posted
// transition: the posted transaction arrives with a brand-new id and only
// `pending_transaction_id` links it back to the old one. Without this, the
// posted transaction would insert as a fresh 'new' row and the pending row
// (holding the split decision) would get deleted by the sync's `removed`
// list — orphaning the Splitwise expense.
//
// One transaction: load the old row, rewrite its primary key and mutable
// fields in place, and carry the split_decisions row along to the new id.
// status/vacation_id are preserved by construction (never included in the
// UPDATE). review_reason/amount_changed_from are only set when the amount
// actually changed on a row that was already 'split' — a 'new' or 'skipped'
// row has no Splitwise expense to reconcile, so it just takes the new amount.
export async function rekeyTransaction(
  oldId: string,
  posted: PlaidTransaction
): Promise<RekeyResult> {
  const d = await dbReady();
  let result: RekeyResult = 'not_found';
  await d.withTransactionAsync(async () => {
    const row = await d.getFirstAsync<{
      id: string; amount: number; status: TransactionStatus; edited_fields: string | null;
    }>(
      `SELECT id, amount, status, edited_fields FROM transactions WHERE id = ?`,
      [oldId]
    );
    if (!row) {
      result = 'not_found';
      return;
    }
    // A row can already occupy the posted id when Plaid inserts the posted
    // transaction in one sync page and only reports its pending_transaction_id
    // in a later one. Rewriting the primary key onto an occupied id would
    // violate PRIMARY KEY and abort the whole sync, so resolve it here.
    if (posted.transaction_id !== oldId) {
      const occupant = await d.getFirstAsync<{ id: string; status: TransactionStatus }>(
        `SELECT id, status FROM transactions WHERE id = ?`,
        [posted.transaction_id]
      );
      if (occupant) {
        // An occupant that is itself 'split' has its own Splitwise expense.
        // Clobbering it would strand that expense, so leave both rows alone
        // and let the caller keep the old row rather than destroy data.
        if (occupant.status === 'split') {
          result = 'conflict';
          return;
        }
        // Otherwise it's the duplicate 'new'/'skipped'/'excluded' row this
        // rekey is meant to supersede — no expense attached, safe to drop.
        await deleteTransactionsByPlaidIds([posted.transaction_id]);
      }
    }
    const name = posted.merchant_name ?? posted.name;
    const changed = Math.round(row.amount * 100) !== Math.round(posted.amount * 100);
    // A locked amount means the user already ruled on this row (Reject, or a
    // hand edit) — re-raising a review over it would bounce the row right
    // back into the queue on every sync, which is reachable whenever
    // posted.transaction_id === oldId (see the comment above this function).
    const amountLocked = parseLocks(row.edited_fields).includes('amount');
    const reviewReason: ReviewReason | null =
      changed && row.status === 'split' && !amountLocked ? 'amount_changed' : null;
    const amountChangedFrom = reviewReason ? row.amount : null;

    const writable = applyLocks(
      { merchant_name: name, amount: posted.amount, date: posted.date },
      row.edited_fields
    );
    // id/pending/review_reason/amount_changed_from are never user-editable.
    const assignments = [
      'id = ?',
      ...Object.keys(writable).map((col) => `${col} = ?`),
      'pending = 0',
      'review_reason = ?',
      'amount_changed_from = ?',
    ];
    await d.runAsync(
      `UPDATE transactions SET ${assignments.join(', ')} WHERE id = ?`,
      [posted.transaction_id, ...Object.values(writable), reviewReason, amountChangedFrom, oldId]
    );
    await d.runAsync(
      `UPDATE split_decisions SET transaction_id = ? WHERE transaction_id = ?`,
      [posted.transaction_id, oldId]
    );
    result = changed ? 'changed' : 'unchanged';
  });
  return result;
}

// A pending split transaction Plaid reports as `removed` without a matching
// `added`/`modified` posting is a reversal: the charge never posted. A
// 'split' row is kept and flagged so the queue can offer to delete the now-
// stranded Splitwise expense; a 'new'/'skipped'/'excluded' row has no expense
// to reconcile, so it's deleted today (mirrors the old unconditional delete).
// Returns the ids that were kept, for logging/testing.
export async function markTransactionsReversed(ids: string[]): Promise<string[]> {
  if (ids.length === 0) return [];
  const d = await dbReady();
  const rows = await getTransactionsByIds(ids);
  const keepIds = rows.filter((r) => r.status === 'split').map((r) => r.id);
  const keepSet = new Set(keepIds);
  const deleteIds = ids.filter((id) => !keepSet.has(id));
  await d.withTransactionAsync(async () => {
    if (keepIds.length > 0) {
      const placeholders = keepIds.map(() => '?').join(',');
      await d.runAsync(
        `UPDATE transactions SET review_reason = 'reversed' WHERE id IN (${placeholders})`,
        keepIds
      );
    }
    if (deleteIds.length > 0) {
      await deleteTransactionsByPlaidIds(deleteIds);
    }
  });
  return keepIds;
}

export async function getSplitDecision(transactionId: string): Promise<SplitDecision | null> {
  const row = await (await dbReady()).getFirstAsync<{
    id: string;
    transaction_id: string;
    splitwise_expense_id: string;
    friend_ids: string;
    friend_names: string;
    amount_each: number;
    created_at: string;
    description: string | null;
  }>(
    `SELECT * FROM split_decisions WHERE transaction_id = ?`,
    [transactionId]
  );
  if (!row) return null;
  return {
    ...row,
    friend_ids: JSON.parse(row.friend_ids),
    friend_names: JSON.parse(row.friend_names),
    description: row.description ?? undefined,
  };
}

// Bound after `description`, in the column order both writes below share.
function receiptParams(d: SplitDecision): (string | number | null)[] {
  return [
    d.receipt_currency ?? null, d.receipt_total ?? null, d.receipt_share ?? null,
    d.charged_amount ?? null, d.fx_rate ?? null,
    d.reference_fx_rate ?? null, d.reference_fx_date ?? null,
  ];
}

export async function insertSplitDecision(
  decision: SplitDecision
): Promise<void> {
  await (await dbReady()).runAsync(
    `INSERT INTO split_decisions (id, transaction_id, splitwise_expense_id, friend_ids, friend_names, amount_each, created_at, description,
       receipt_currency, receipt_total, receipt_share, charged_amount, fx_rate, reference_fx_rate, reference_fx_date)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      decision.id,
      decision.transaction_id,
      decision.splitwise_expense_id,
      JSON.stringify(decision.friend_ids),
      JSON.stringify(decision.friend_names),
      decision.amount_each,
      decision.created_at,
      decision.description ?? null,
      ...receiptParams(decision),
    ]
  );
}

export async function upsertSplitDecision(decision: SplitDecision): Promise<void> {
  await (await dbReady()).runAsync(
    `INSERT INTO split_decisions (id, transaction_id, splitwise_expense_id, friend_ids, friend_names, amount_each, created_at, description,
       receipt_currency, receipt_total, receipt_share, charged_amount, fx_rate, reference_fx_rate, reference_fx_date)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(transaction_id) DO UPDATE SET
       splitwise_expense_id = excluded.splitwise_expense_id,
       friend_ids = excluded.friend_ids,
       friend_names = excluded.friend_names,
       amount_each = excluded.amount_each,
       description = excluded.description,
       receipt_currency = excluded.receipt_currency,
       receipt_total = excluded.receipt_total,
       receipt_share = excluded.receipt_share,
       charged_amount = excluded.charged_amount,
       fx_rate = excluded.fx_rate,
       reference_fx_rate = excluded.reference_fx_rate,
       reference_fx_date = excluded.reference_fx_date`,
    [
      decision.id,
      decision.transaction_id,
      decision.splitwise_expense_id,
      JSON.stringify(decision.friend_ids),
      JSON.stringify(decision.friend_names),
      decision.amount_each,
      decision.created_at,
      decision.description ?? null,
      ...receiptParams(decision),
    ]
  );
}

// Every caller pairs this with reverting the transaction to 'new' (see
// transactionStore.deleteSplit and revertCombinedSplit below), so this is
// also where an `amount` lock is dropped: it was protecting a same-id rekey
// against re-raising a since-resolved review (see revertReviewedAmount's
// comment), and it must not outlive the split it was protecting — otherwise
// a re-split transaction stays stuck at the wrong amount forever. Every
// other lock is left alone.
export async function deleteSplitDecision(transactionId: string): Promise<void> {
  const d = await dbReady();
  await d.runAsync(
    `DELETE FROM split_decisions WHERE transaction_id = ?`,
    [transactionId]
  );
  const row = await d.getFirstAsync<{ edited_fields: string | null }>(
    `SELECT edited_fields FROM transactions WHERE id = ?`,
    [transactionId]
  );
  await d.runAsync(
    `UPDATE transactions SET edited_fields = ? WHERE id = ?`,
    [removeLocks(row?.edited_fields, ['amount']), transactionId]
  );
}

// Atomically persist every member's decision row and flip its transaction to
// 'split'. Wrapped in a single SQLite transaction so a mid-batch failure rolls
// back the whole combined split locally (no half-written members).
export async function persistCombinedSplit(decisions: SplitDecision[]): Promise<void> {
  await (await dbReady()).withTransactionAsync(async () => {
    for (const d of decisions) {
      await insertSplitDecision(d);
      await updateTransactionStatus(d.transaction_id, 'split');
    }
  });
}

// Atomically delete every member's decision row and revert its transaction to
// 'new'. Single transaction so a failure can't leave the group half-reverted.
export async function revertCombinedSplit(transactionIds: string[]): Promise<void> {
  await (await dbReady()).withTransactionAsync(async () => {
    for (const id of transactionIds) {
      await deleteSplitDecision(id);
      await updateTransactionStatus(id, 'new');
    }
  });
}

// Retention is uniform across every source, by design: a manual entry or an
// excluded (soft-deleted) row ages out at 6 months exactly like a Plaid or
// Splitwise-imported row does. This was weighed during the transaction-editing
// feature's review and kept as-is — the data-loss concern that feature raised
// was about the user-triggered "disconnect last bank" path (deleteAllTransactions,
// below), a separate and already-scoped risk, not this uniform time-based prune.
export async function pruneOldTransactions(): Promise<void> {
  await (await dbReady()).runAsync(
    `DELETE FROM transactions WHERE created_at < datetime('now', '-6 months')`,
    []
  );
}

// Called when the user disconnects their last bank. Only Plaid-origin rows are
// cleared. An imported Splitwise row and a manual row each have no other local
// source of truth — the Splitwise watermark has already advanced past the
// former, and the latter was never anywhere but here — so deleting either is
// unrecoverable.
//
// This is an allowlist, not a denylist. A denylist ("everything except
// splitwise") silently destroys every source added later, which is exactly how
// manual rows would have been lost. The `IS NULL` arm is required: every row
// written before the source column existed has NULL, and `source <> 'plaid'`
// would evaluate to NULL rather than true for those, matching nothing.
export async function deleteAllTransactions(): Promise<void> {
  const d = await dbReady();
  const predicate = `source IS NULL OR source = 'plaid'`;
  await d.withTransactionAsync(async () => {
    // Decisions deleted first, via a subquery over the still-intact
    // transactions table — deleting transactions first would leave nothing
    // for this subquery to match.
    await d.runAsync(
      `DELETE FROM split_decisions WHERE transaction_id IN (SELECT id FROM transactions WHERE ${predicate})`,
      []
    );
    await d.runAsync(`DELETE FROM transactions WHERE ${predicate}`, []);
  });
}

function mapVacationRow(row: {
  id: string; name: string; start_date: string | null; end_date: string | null; status: VacationStatus;
  splitwise_group_id: string | null; splitwise_group_name: string | null;
  splitwise_group_member_ids: string | null; created_at: string; started_at: string | null; ended_at: string | null;
}): Vacation {
  return {
    ...row,
    splitwise_group_member_ids: row.splitwise_group_member_ids
      ? JSON.parse(row.splitwise_group_member_ids)
      : null,
  };
}

export async function createVacation(input: CreateVacationInput): Promise<Vacation> {
  const d = await dbReady();
  if (input.start_date && input.end_date) {
    // Overlap = existing.start <= new.end AND new.start <= existing.end.
    const conflicts = await d.getAllAsync(
      `SELECT id FROM vacations
       WHERE status IN ('draft','active')
         AND start_date IS NOT NULL AND end_date IS NOT NULL
         AND start_date <= ? AND end_date >= ?`,
      [input.end_date, input.start_date]
    );
    if (conflicts.length > 0) {
      throw new VacationConflictError('overlap', 'Dates overlap an existing vacation.');
    }
  }
  const now = new Date().toISOString();
  const vacation: Vacation = {
    id: generateId('vac'),
    name: input.name,
    start_date: input.start_date ?? null,
    end_date: input.end_date ?? null,
    status: 'draft',
    splitwise_group_id: input.splitwise_group_id ?? null,
    splitwise_group_name: input.splitwise_group_name ?? null,
    splitwise_group_member_ids: input.splitwise_group_member_ids ?? null,
    created_at: now,
    started_at: null,
    ended_at: null,
  };
  await d.runAsync(
    `INSERT INTO vacations (id, name, start_date, end_date, status, splitwise_group_id, splitwise_group_name, splitwise_group_member_ids, created_at, started_at, ended_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      vacation.id, vacation.name, vacation.start_date, vacation.end_date, vacation.status,
      vacation.splitwise_group_id, vacation.splitwise_group_name,
      vacation.splitwise_group_member_ids ? JSON.stringify(vacation.splitwise_group_member_ids) : null,
      vacation.created_at, vacation.started_at, vacation.ended_at,
    ]
  );
  return vacation;
}

export async function getVacations(): Promise<Vacation[]> {
  const rows = await (await dbReady()).getAllAsync<Parameters<typeof mapVacationRow>[0]>(
    `SELECT * FROM vacations
     ORDER BY CASE status WHEN 'ended' THEN 1 ELSE 0 END, COALESCE(start_date, created_at) DESC`,
    []
  );
  return rows.map(mapVacationRow);
}

export async function getVacation(id: string): Promise<Vacation | null> {
  const row = await (await dbReady()).getFirstAsync<Parameters<typeof mapVacationRow>[0]>(
    `SELECT * FROM vacations WHERE id = ?`,
    [id]
  );
  return row ? mapVacationRow(row) : null;
}

export async function getActiveVacation(): Promise<Vacation | null> {
  const row = await (await dbReady()).getFirstAsync<Parameters<typeof mapVacationRow>[0]>(
    `SELECT * FROM vacations WHERE status = 'active'`,
    []
  );
  return row ? mapVacationRow(row) : null;
}

export async function startVacation(id: string): Promise<void> {
  const others = await (await dbReady()).getAllAsync<{ id: string }>(
    `SELECT id FROM vacations WHERE status = 'active' AND id != ?`,
    [id]
  );
  if (others.length > 0) {
    throw new VacationConflictError('already_active', 'Another vacation is already active.');
  }
  await (await dbReady()).runAsync(
    `UPDATE vacations SET status = 'active', started_at = ? WHERE id = ?`,
    [new Date().toISOString(), id]
  );
}

export async function endVacation(id: string): Promise<void> {
  await (await dbReady()).runAsync(
    `UPDATE vacations SET status = 'ended', ended_at = ? WHERE id = ?`,
    [new Date().toISOString(), id]
  );
}

export async function updateVacationDates(
  id: string,
  startDate: string | null,
  endDate: string | null
): Promise<void> {
  const d = await dbReady();
  if (startDate && endDate) {
    // The same overlap rule createVacation applies, minus this vacation
    // itself — every trip overlaps its own dates.
    const conflicts = await d.getAllAsync(
      `SELECT id FROM vacations
       WHERE status IN ('draft','active')
         AND id != ?
         AND start_date IS NOT NULL AND end_date IS NOT NULL
         AND start_date <= ? AND end_date >= ?`,
      [id, endDate, startDate]
    );
    if (conflicts.length > 0) {
      throw new VacationConflictError('overlap', 'Dates overlap an existing vacation.');
    }
  }
  await d.runAsync(
    `UPDATE vacations SET start_date = ?, end_date = ? WHERE id = ?`,
    [startDate, endDate, id]
  );
}

/**
 * Link or unlink a vacation's Splitwise group. Pass null to unlink.
 *
 * The three group columns are one fact and are always written together —
 * a vacation with an id but no member ids would silently stop pre-selecting
 * the right people in the split picker.
 *
 * Unlike updateVacationDates this needs no conflict check and no reconcile:
 * a group cannot change a vacation's status.
 */
export async function updateVacationGroup(
  id: string,
  group: SplitwiseGroup | null
): Promise<void> {
  await (await dbReady()).runAsync(
    `UPDATE vacations
     SET splitwise_group_id = ?, splitwise_group_name = ?, splitwise_group_member_ids = ?
     WHERE id = ?`,
    [
      group?.id ?? null,
      group?.name ?? null,
      group ? JSON.stringify(group.member_ids) : null,
      id,
    ]
  );
}

/**
 * Every committed, bucketed transaction, joined to its split decision and its
 * vacation. `bucket IS NOT NULL` is what excludes both uncommitted
 * transactions and everything that predates the spending tracker.
 *
 * The vacation join supplies the dates monthKeyOf needs, so editing a trip's
 * dates moves its whole spend to the new month without a rewrite.
 */
export async function getSpendingRows(): Promise<SpendRow[]> {
  return (await dbReady()).getAllAsync<SpendRow>(
    `SELECT t.id, t.merchant_name, t.amount, t.currency, t.date, t.status,
            t.bucket, t.bucket_source, t.vacation_id,
            s.splitwise_expense_id, s.amount_each,
            v.name        AS vacation_name,
            v.start_date  AS vacation_start_date,
            v.started_at  AS vacation_started_at,
            v.created_at  AS vacation_created_at
     FROM transactions t
     LEFT JOIN split_decisions s ON s.transaction_id = t.id
     LEFT JOIN vacations v       ON v.id = t.vacation_id
     WHERE t.status IN ('split','skipped') AND t.bucket IS NOT NULL
     ORDER BY t.date DESC`,
    []
  );
}

export async function deleteVacation(id: string): Promise<void> {
  await (await dbReady()).withTransactionAsync(async () => {
    await (await dbReady()).runAsync(
      `UPDATE transactions SET vacation_id = NULL WHERE vacation_id = ? AND status = 'new'`,
      [id]
    );
    await (await dbReady()).runAsync(`DELETE FROM vacations WHERE id = ?`, [id]);
  });
}

/** The synthetic transactions id for an imported Splitwise expense. */
export function importedTransactionId(expenseId: string): string {
  return `sw:${expenseId}`;
}

type InboxRow = Omit<SplitwiseInboxItem, 'participants'> & { participants: string };

function mapInboxRow(r: InboxRow): SplitwiseInboxItem {
  return { ...r, participants: JSON.parse(r.participants), edited_fields: parseLocks(r.edited_fields) };
}

export async function getSplitwiseInbox(): Promise<SplitwiseInboxItem[]> {
  const rows = await (await dbReady()).getAllAsync<InboxRow>(
    `SELECT * FROM splitwise_inbox WHERE state = 'pending' ORDER BY date DESC`,
    []
  );
  return rows.map(mapInboxRow);
}

/**
 * Record (or refresh) an offered expense.
 *
 * `state` is deliberately absent from the UPDATE SET list: a dismissed
 * expense that the payer later edits comes back through the poll, and
 * resurrecting it as pending would re-offer something the user already said
 * no to.
 */
export async function upsertInboxItem(item: SplitwiseInboxItem): Promise<void> {
  const d = await dbReady();
  const existing = await d.getFirstAsync<{ edited_fields: string | null }>(
    `SELECT edited_fields FROM splitwise_inbox WHERE expense_id = ?`,
    [item.expense_id]
  );
  if (!existing) {
    await d.runAsync(
      `INSERT INTO splitwise_inbox
         (expense_id, description, cost, currency, date, payer_name, my_share, participants, group_id, state, fetched_at, edited_fields)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
      [
        item.expense_id, item.description, item.cost, item.currency, item.date,
        item.payer_name, item.my_share, JSON.stringify(item.participants),
        item.group_id, item.state, item.fetched_at,
      ]
    );
    return;
  }
  const writable = applyLocks(
    {
      description: item.description, cost: item.cost, currency: item.currency,
      date: item.date, payer_name: item.payer_name, my_share: item.my_share,
    },
    existing.edited_fields
  );
  const assignments = [
    ...Object.keys(writable).map((col) => `${col} = ?`),
    'participants = ?',
    'group_id = ?',
    'fetched_at = ?',
  ];
  await d.runAsync(
    `UPDATE splitwise_inbox SET ${assignments.join(', ')} WHERE expense_id = ?`,
    [
      ...Object.values(writable), JSON.stringify(item.participants),
      item.group_id, item.fetched_at, item.expense_id,
    ]
  );
}

/** Fields a user may edit on an unaccepted inbox row. */
export interface InboxFieldPatch {
  description?: string;
  cost?: number;
  date?: string;
  my_share?: number;
}

export async function updateInboxItemFields(
  expenseId: string,
  patch: InboxFieldPatch
): Promise<void> {
  const keys = Object.keys(patch) as (keyof InboxFieldPatch)[];
  if (keys.length === 0) return;
  const d = await dbReady();
  const row = await d.getFirstAsync<{ edited_fields: string | null }>(
    `SELECT edited_fields FROM splitwise_inbox WHERE expense_id = ?`,
    [expenseId]
  );
  if (!row) return;
  const assignments = [...keys.map((col) => `${col} = ?`), 'edited_fields = ?'];
  await d.runAsync(
    `UPDATE splitwise_inbox SET ${assignments.join(', ')} WHERE expense_id = ?`,
    [...keys.map((k) => patch[k] as string | number), addLocks(row.edited_fields, keys), expenseId]
  );
}

export async function dismissInboxItem(expenseId: string): Promise<void> {
  await (await dbReady()).runAsync(
    `UPDATE splitwise_inbox SET state = 'dismissed' WHERE expense_id = ?`,
    [expenseId]
  );
}

export async function getLocalExpenseState(
  expenseId: string
): Promise<{ imported: boolean; dismissed: boolean }> {
  const d = await dbReady();
  const tx = await d.getFirstAsync<{ n: number }>(
    `SELECT COUNT(*) AS n FROM transactions WHERE id = ?`,
    [importedTransactionId(expenseId)]
  );
  const inbox = await d.getFirstAsync<{ state: string }>(
    `SELECT state FROM splitwise_inbox WHERE expense_id = ?`,
    [expenseId]
  );
  return { imported: (tx?.n ?? 0) > 0, dismissed: inbox?.state === 'dismissed' };
}

/**
 * Inbox field name → the name the lock carries after acceptance.
 *
 * Three map to real transactions columns. 'my_share' maps to itself because it
 * has no column of its own — it becomes split_decisions.amount_each, which
 * updateImportedExpense guards separately. Keeping it in the list is what makes
 * an edited share survive acceptance; applyLocks ignores it harmlessly when
 * filtering a write that does not carry that key.
 */
const INBOX_TO_TX_FIELD: Record<string, string> = {
  description: 'merchant_name',
  cost: 'amount',
  date: 'date',
  my_share: 'my_share',
};

function txLocksFromInbox(raw: string | string[] | null | undefined): string | null {
  const mapped = parseLocks(raw)
    .map((f) => INBOX_TO_TX_FIELD[f])
    .filter((f): f is string => !!f);
  return serializeLocks(mapped);
}

/**
 * Materialize an approved expense as a transaction plus its split decision.
 *
 * `amount` is the WHOLE expense cost and `amount_each` is the user's own owed
 * share — the same contract Plaid-sourced splits use, which is what lets
 * spend.ts count the user's share without knowing this row is special.
 *
 * Bucket is written directly rather than via updateTransactionStatus(), whose
 * materializeBuckets() would re-resolve and overwrite the user's explicit pick.
 */
export async function acceptSplitwiseExpense(
  item: SplitwiseInboxItem,
  bucket: Bucket,
  vacationId: string | null
): Promise<void> {
  const d = await dbReady();
  const id = importedTransactionId(item.expense_id);
  const now = new Date().toISOString();
  // A vacation's spend is Travel by definition, and the bucket chip renders
  // locked for it — so the caller's pick is ignored when a vacation applies.
  const finalBucket: Bucket = vacationId ? 'travel' : bucket;
  const finalSource: BucketSource = vacationId ? 'vacation' : 'manual';

  const inboxRow = await d.getFirstAsync<{ edited_fields: string | null }>(
    `SELECT edited_fields FROM splitwise_inbox WHERE expense_id = ?`,
    [item.expense_id]
  );
  const txLocks = txLocksFromInbox(inboxRow?.edited_fields);

  await d.withTransactionAsync(async () => {
    await d.runAsync(
      `INSERT OR REPLACE INTO transactions
         (id, merchant_name, amount, currency, date, status, pending, created_at,
          vacation_id, bucket, bucket_source, plaid_category, source, payer_name, edited_fields)
       VALUES (?, ?, ?, ?, ?, 'split', 0, ?, ?, ?, ?, NULL, ?, ?, ?)`,
      [id, item.description, item.cost, item.currency, item.date, now,
       vacationId, finalBucket, finalSource, 'splitwise', item.payer_name, txLocks]
    );
    await d.runAsync(
      `INSERT OR REPLACE INTO split_decisions
         (id, transaction_id, splitwise_expense_id, friend_ids, friend_names, amount_each, created_at, description)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`,
      [generateId('sd'), id, item.expense_id,
       JSON.stringify(item.participants.map((p) => p.id)),
       JSON.stringify(item.participants.map((p) => p.name)),
       item.my_share, now]
    );
    await d.runAsync(`DELETE FROM splitwise_inbox WHERE expense_id = ?`, [item.expense_id]);
  });
}

/**
 * Apply an upstream edit to an already-imported expense.
 *
 * Only the payer's facts are rewritten, gated on the row's locked fields.
 * bucket, bucket_source, and vacation_id are the user's and are left strictly
 * alone.
 */
export async function updateImportedExpense(item: SplitwiseInboxItem): Promise<void> {
  const d = await dbReady();
  const id = importedTransactionId(item.expense_id);
  const row = await d.getFirstAsync<{ edited_fields: string | null }>(
    `SELECT edited_fields FROM transactions WHERE id = ?`,
    [id]
  );
  const locks = parseLocks(row?.edited_fields);
  const writable = applyLocks(
    {
      merchant_name: item.description, amount: item.cost,
      currency: item.currency, date: item.date,
    },
    row?.edited_fields
  );
  await d.withTransactionAsync(async () => {
    // payer_name is the payer's own fact and is never user-editable.
    const assignments = [
      ...Object.keys(writable).map((col) => `${col} = ?`),
      'payer_name = ?',
    ];
    await d.runAsync(
      `UPDATE transactions SET ${assignments.join(', ')} WHERE id = ?`,
      [...Object.values(writable), item.payer_name, id]
    );
    // amount_each carries the user's share. It is locked under the inbox-side
    // name 'my_share', which has no transactions column of its own.
    if (locks.includes('my_share')) {
      await d.runAsync(
        `UPDATE split_decisions SET friend_ids = ?, friend_names = ? WHERE transaction_id = ?`,
        [
          JSON.stringify(item.participants.map((p) => p.id)),
          JSON.stringify(item.participants.map((p) => p.name)),
          id,
        ]
      );
    } else {
      await d.runAsync(
        `UPDATE split_decisions SET amount_each = ?, friend_ids = ?, friend_names = ? WHERE transaction_id = ?`,
        [
          item.my_share,
          JSON.stringify(item.participants.map((p) => p.id)),
          JSON.stringify(item.participants.map((p) => p.name)),
          id,
        ]
      );
    }
  });
}

/**
 * Drop an imported expense locally. NEVER calls Splitwise — the expense
 * belongs to whoever paid for it.
 *
 * `tombstone` distinguishes the user removing a row by hand (leave a
 * 'dismissed' marker so the next poll doesn't re-offer it) from the expense
 * having been deleted upstream (no marker needed; it can never come back).
 */
export async function deleteImportedExpense(expenseId: string, tombstone: boolean): Promise<void> {
  const d = await dbReady();
  const id = importedTransactionId(expenseId);
  await d.withTransactionAsync(async () => {
    await d.runAsync(`DELETE FROM split_decisions WHERE transaction_id = ?`, [id]);
    await d.runAsync(`DELETE FROM transactions WHERE id = ?`, [id]);
    await d.runAsync(`DELETE FROM splitwise_inbox WHERE expense_id = ?`, [expenseId]);
    if (tombstone) {
      await d.runAsync(
        `INSERT INTO splitwise_inbox
           (expense_id, description, cost, currency, date, payer_name, my_share, participants, group_id, state, fetched_at)
         VALUES (?, '', 0, '', '', '', 0, '[]', NULL, 'dismissed', ?)`,
        [expenseId, new Date().toISOString()]
      );
    }
  });
}

export async function getCachedFriends(): Promise<SplitwiseFriend[]> {
  const rows = await (await dbReady()).getAllAsync<{
    id: string; display_name: string; avatar_url: string | null;
  }>(`SELECT id, display_name, avatar_url FROM splitwise_friends ORDER BY display_name`, []);
  return rows.map((r) => ({ ...r, avatar_url: r.avatar_url ?? null }));
}

// Wholesale replace, not merge: a friend removed on Splitwise must disappear
// locally. Safe because nothing holds a foreign key to this table — split
// history denormalizes friend_names for exactly this reason.
export async function replaceCachedFriends(friends: SplitwiseFriend[]): Promise<void> {
  const d = await dbReady();
  const cachedAt = new Date().toISOString();
  await d.withTransactionAsync(async () => {
    await d.runAsync(`DELETE FROM splitwise_friends`, []);
    for (const f of friends) {
      await d.runAsync(
        `INSERT INTO splitwise_friends (id, display_name, avatar_url, cached_at) VALUES (?, ?, ?, ?)`,
        [f.id, f.display_name, f.avatar_url, cachedAt]
      );
    }
  });
}

export async function getCachedGroups(): Promise<SplitwiseGroup[]> {
  const rows = await (await dbReady()).getAllAsync<{
    id: string; name: string; member_ids: string; member_names: string;
  }>(`SELECT id, name, member_ids, member_names FROM splitwise_groups ORDER BY name`, []);
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    member_ids: JSON.parse(r.member_ids),
    member_names: JSON.parse(r.member_names),
  }));
}

// Wholesale replace, same rationale as replaceCachedFriends above.
export async function replaceCachedGroups(groups: SplitwiseGroup[]): Promise<void> {
  const d = await dbReady();
  const cachedAt = new Date().toISOString();
  await d.withTransactionAsync(async () => {
    await d.runAsync(`DELETE FROM splitwise_groups`, []);
    for (const g of groups) {
      await d.runAsync(
        `INSERT INTO splitwise_groups (id, name, member_ids, member_names, cached_at) VALUES (?, ?, ?, ?, ?)`,
        [g.id, g.name, JSON.stringify(g.member_ids), JSON.stringify(g.member_names), cachedAt]
      );
    }
  });
}

export async function getPendingOps(): Promise<PendingOp[]> {
  return (await dbReady()).getAllAsync<PendingOp>(
    `SELECT * FROM pending_splitwise_ops ORDER BY created_at ASC`, []
  );
}

// Collapses before writing: the queue's invariant is at most one pending op per
// transaction, so an edit folds into an unsent create instead of chasing it.
export async function enqueueOp(op: PendingOp): Promise<void> {
  const d = await dbReady();
  const current = await getPendingOps();
  const next = collapseOps(current, op);
  await d.withTransactionAsync(async () => {
    await d.runAsync(`DELETE FROM pending_splitwise_ops`, []);
    for (const o of next) {
      await d.runAsync(
        `INSERT INTO pending_splitwise_ops
           (id, op_type, transaction_id, expense_id, payload, attempts, last_error, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [o.id, o.op_type, o.transaction_id, o.expense_id, o.payload, o.attempts, o.last_error, o.created_at]
      );
    }
  });
}

export async function dequeueOp(id: string): Promise<void> {
  await (await dbReady()).runAsync(`DELETE FROM pending_splitwise_ops WHERE id = ?`, [id]);
}

export async function recordOpFailure(id: string, error: string): Promise<void> {
  await (await dbReady()).runAsync(
    `UPDATE pending_splitwise_ops SET attempts = attempts + 1, last_error = ? WHERE id = ?`,
    [error, id]
  );
}

// Fills in the Splitwise expense id after a create lands — either the normal
// success path, or a retry that adopted a matching expense instead of
// creating a duplicate (see splitwiseQueue.findMatchingExpense).
export async function backfillExpenseId(transactionId: string, expenseId: string): Promise<void> {
  await (await dbReady()).runAsync(
    `UPDATE split_decisions SET splitwise_expense_id = ? WHERE transaction_id = ?`,
    [expenseId, transactionId]
  );
}
