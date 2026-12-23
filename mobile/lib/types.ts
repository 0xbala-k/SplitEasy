// mobile/lib/types.ts

import type { Bucket, BucketSource } from '@/lib/buckets';

// Where a transaction came from. Absent/'plaid' on every row written before
// the Splitwise inbox shipped, so readers must treat NULL as 'plaid'.
// 'manual' rows have no upstream at all — they are the user's only copy.
export type TransactionSource = 'plaid' | 'splitwise' | 'manual';

// One participant's slice of a Splitwise expense. paid_share/owed_share are
// decimal strings ("12.50"), not numbers — parse at the boundary.
export interface SplitwiseExpenseUser {
  user: { id: number; first_name: string | null; last_name: string | null };
  paid_share: string;
  owed_share: string;
}

// Raw expense from GET /get_expenses.
export interface RawSplitwiseExpense {
  id: number;
  description: string;
  cost: string;
  currency_code: string;
  date: string;              // ISO-8601 datetime, NOT a calendar date
  group_id: number | null;
  payment: boolean;          // true for a settlement transfer, not spending
  deleted_at: string | null;
  updated_at: string;
  users: SplitwiseExpenseUser[];
}

export type InboxState = 'pending' | 'dismissed';

// A friend-paid expense awaiting the user's accept/dismiss decision.
export interface SplitwiseInboxItem {
  expense_id: string;
  description: string;
  cost: number;              // full expense cost, dollars
  currency: string;
  date: string;              // "YYYY-MM-DD", device-local
  payer_name: string;
  my_share: number;          // the user's owed_share, dollars
  participants: { id: string; name: string }[];  // everyone except the user
  group_id: string | null;
  state: InboxState;
  fetched_at: string;        // ISO-8601 datetime
  // Field names the user has edited by hand, e.g. ["merchant_name","amount"].
  // Upstream syncs must not overwrite these. Stored as a JSON string; parsed
  // at the DB boundary like split_decisions.friend_ids already is. Never
  // contains 'bucket' — see the spec's data-model section.
  edited_fields?: string[] | null;
}

// 'excluded' is a soft delete: the row survives so a sync cannot resurrect it,
// but every query in the app filters it out by construction, because they all
// test status positively ("= 'new'", "IN ('split','skipped')").
export type TransactionStatus = 'new' | 'split' | 'skipped' | 'excluded';

export type ReviewReason = 'amount_changed' | 'reversed';

// Outcome of rekeying a pending transaction's row onto its posted Plaid id.
// 'conflict' = another transaction already occupies the posted id and holds its
// own Splitwise expense; both rows are left untouched rather than clobbered.
export type RekeyResult = 'unchanged' | 'changed' | 'not_found' | 'conflict';

export interface Transaction {
  id: string;            // Plaid transaction_id
  merchant_name: string;
  amount: number;        // always positive (debits only)
  currency: string;
  date: string;          // ISO-8601 date e.g. "2026-04-15"
  status: TransactionStatus;
  pending: boolean;
  created_at: string;    // ISO-8601 datetime; used for 6-month prune
  vacation_id?: string | null; // set while assigned to a vacation
  review_reason?: ReviewReason | null; // set when a pending→posted transition needs user attention
  amount_changed_from?: number | null; // previous amount, for "was $X → now $Y"; set alongside review_reason='amount_changed'
  // Spending tracker. `bucket` is NULL until the transaction is committed by a
  // skip or a split — that is what keeps uncommitted transactions, and every
  // transaction that predates this feature, out of the tracker.
  bucket?: Bucket | null;
  bucket_source?: BucketSource | null;
  plaid_category?: string | null;   // personal_finance_category.detailed
  // Where this row came from. NULL means Plaid (every row predating the
  // Splitwise inbox). Only 'splitwise' rows get special treatment.
  source?: TransactionSource | null;
  payer_name?: string | null;   // who paid; only meaningful when source='splitwise'
  // Field names the user has edited by hand, e.g. ["merchant_name","amount"].
  // Upstream syncs must not overwrite these. Stored as a JSON string; parsed
  // at the DB boundary like split_decisions.friend_ids already is. Never
  // contains 'bucket' — see the spec's data-model section.
  edited_fields?: string[] | null;
}

export interface SplitDecision {
  id: string;                    // locally generated UUID
  transaction_id: string;
  /**
   * Splitwise's expense id, and the idempotency key for pushes.
   *
   * Null while the split is committed locally but not yet accepted by
   * Splitwise (see pending_splitwise_ops). Every consumer must handle null —
   * grouping keys fall back to transaction_id.
   */
  splitwise_expense_id: string | null;
  friend_ids: string[];          // stored as JSON in DB; parsed on read
  friend_names: string[];        // same order as friend_ids; for offline display
  amount_each: number;
  created_at: string;
  description?: string;          // custom title; falls back to merchant_name for display
  // Set only when the receipt was in another currency than the charge (a rupee
  // receipt on a dollar card). The Splitwise expense is then in
  // receipt_currency, while amount_each stays in the transaction's currency so
  // spending totals never mix the two.
  receipt_currency?: string | null;    // ISO code, e.g. "INR"
  receipt_total?: number | null;       // expense cost, in receipt_currency
  receipt_share?: number | null;       // the user's own share, in receipt_currency
  charged_amount?: number | null;      // what the bank charged, e.g. USD
  fx_rate?: number | null;             // implied: charged_amount / receipt_total
  reference_fx_rate?: number | null;   // market rate it was checked against
  reference_fx_date?: string | null;   // "YYYY-MM-DD" that rate was published
}

export type PendingOpType = 'create' | 'update' | 'delete';

export interface PendingOp {
  id: string;
  op_type: PendingOpType;
  transaction_id: string | null;
  expense_id: string | null;
  /** JSON-serialized ExpenseParams. */
  payload: string;
  attempts: number;
  last_error: string | null;
  created_at: string;
}

export interface TransactionWithSplit extends Transaction {
  split?: Pick<SplitDecision, 'friend_names' | 'amount_each'>;
}

export interface SplitwiseFriend {
  id: string;
  display_name: string;
  avatar_url: string | null;
}

// Raw Plaid transaction shape from the Worker response
export interface PlaidTransaction {
  transaction_id: string;
  merchant_name: string | null;
  name: string;           // fallback display name
  amount: number;         // always > 0 after Worker filters credits
  iso_currency_code: string | null;
  date: string;
  pending: boolean;
  // When Plaid transitions a pending transaction to posted, the posted
  // transaction carries a new transaction_id and points back at the old
  // (now-removed) pending id here. Used to rekey the local row instead of
  // treating the posted transaction as brand new.
  pending_transaction_id?: string | null;
  // Plaid's own categorization, forwarded untouched by the Worker. Seeds the
  // spending bucket; absent on some institutions' feeds.
  personal_finance_category?: {
    primary: string;
    detailed: string;
    confidence_level?: string;
  } | null;
}

export interface PlaidTransactionsResponse {
  added: PlaidTransaction[];
  modified: PlaidTransaction[];
  removed: { transaction_id: string }[];
  next_cursor: string;
  has_more: boolean;
}

export interface SplitwiseAuthResponse {
  access_token: string;
  user_id: string;
  display_name: string;
  avatar_url: string | null;
}

// A row in the History list. A combined split (multiple transactions sharing one
// Splitwise expense) collapses into a single item with `combined` populated.
export interface HistoryItem {
  id: string;                 // transaction id for single rows; expense id for combined rows
  merchant_name: string;      // display title (description ?? merchant_name)
  amount: number;             // total (summed across members for combined rows)
  currency: string;           // from the (first) member transaction
  date: string;
  status: TransactionStatus;
  split?: { friend_names: string[]; amount_each: number };
  /** Present when the split was made in the receipt's own currency. */
  receipt?: { currency: string; total: number; my_share: number };
  combined?: { expense_id: string; transaction_ids: string[]; count: number };
  // Spending bucket, for the tag on the row. A combined row carries its first
  // member's bucket; re-tagging the row moves every member.
  bucket?: Bucket | null;
  vacation_id?: string | null;
  source?: TransactionSource | null;
  payer_name?: string | null;
}

// A row in the "Needs review" queue: a transaction whose pending→posted
// transition needs user attention (amount changed, or the pending charge was
// reversed and never posted). A combined split's members collapse into a
// single row keyed by the shared Splitwise expense, same as HistoryItem.
export interface ReviewItem {
  id: string;                  // tx id for single rows; expense id for combined
  merchant_name: string;
  amount: number;              // new total (summed for combined)
  amount_changed_from: number | null;  // old total (summed for combined)
  currency: string;
  date: string;
  reason: ReviewReason;
  split: { friend_names: string[]; amount_each: number };
  /** Present when the split was made in the receipt's own currency. */
  receipt?: { currency: string; total: number; my_share: number };
  /**
   * Splitwise's id for the expense, or null while the split's create is still
   * queued (see pending_splitwise_ops). This is the ONLY field any Splitwise
   * call may use — `expense_id` below can be a Plaid transaction id.
   */
  splitwise_expense_id: string | null;
  /**
   * Stable key for collapsing a combined split's members into one row.
   * Falls back to the transaction id when the split has not pushed yet, so it
   * is never null and never safe to send to Splitwise.
   */
  expense_id: string;
  transaction_ids: string[];   // 1 entry for single, N for combined — flagged members only
  /**
   * Every transaction sharing this Splitwise expense, flagged or not.
   *
   * `amount` is summed across all of these, so the total pushed to Splitwise
   * is the expense's real total. `transaction_ids` stays flagged-only — those
   * are the rows whose review is being resolved.
   */
  member_transaction_ids: string[];
}

export type VacationStatus = 'draft' | 'active' | 'ended';

export interface Vacation {
  id: string;
  name: string;
  start_date: string | null;   // ISO-8601 date "YYYY-MM-DD"
  end_date: string | null;
  status: VacationStatus;
  splitwise_group_id: string | null;
  splitwise_group_name: string | null;
  splitwise_group_member_ids: string[] | null;
  created_at: string;
  started_at: string | null;
  ended_at: string | null;
}

export interface CreateVacationInput {
  name: string;
  start_date?: string | null;
  end_date?: string | null;
  splitwise_group_id?: string | null;
  splitwise_group_name?: string | null;
  splitwise_group_member_ids?: string[] | null;
}

export interface SplitwiseGroup {
  id: string;
  name: string;
  member_ids: string[];
  member_names: string[];
}

// Mirrors the Worker's ParsedItem/ParsedReceipt shape (workers/src/receipt.ts).
export interface ParsedItem {
  name: string;
  quantity: number;
  price_cents: number;
}

export interface ParsedReceipt {
  merchant: string | null;
  // Optional: a Worker deployed before rupee receipts does not send these.
  currency?: string;
  date?: string | null;
  round_off_cents?: number;
  items: ParsedItem[];
  subtotal_cents: number | null;
  tax_cents: number;
  tip_cents: number;
  total_cents: number | null;
}
