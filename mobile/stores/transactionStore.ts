// mobile/stores/transactionStore.ts
import { create } from 'zustand';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { fetchTransactions, WorkerError } from '@/lib/worker';
import { deleteExpense, getExpensesUpdatedAfter, getExpense, updateExpense, SplitwiseAuthError } from '@/lib/splitwise';
import { decideInboxAction } from '@/lib/splitwiseInbox';
import {
  getNewTransactions,
  upsertTransactions,
  updateTransactionStatus,
  deleteSplitDecision,
  persistCombinedSplit,
  revertCombinedSplit,
  rekeyTransaction,
  markTransactionsReversed,
  getReviewTransactions,
  clearReview,
  revertReviewedAmount,
  deleteTransactionsByPlaidIds,
  getSplitDecision,
  upsertSplitDecision,
  getMerchantBuckets,
  setTransactionBucket,
  getSplitwiseInbox,
  upsertInboxItem,
  dismissInboxItem as dbDismissInboxItem,
  getLocalExpenseState,
  acceptSplitwiseExpense,
  updateImportedExpense,
  deleteImportedExpense,
  updateTransactionFields,
  updateInboxItemFields,
  excludeTransaction as dbExcludeTransaction,
  restoreTransaction as dbRestoreTransaction,
  createManualTransaction as dbCreateManualTransaction,
  TransactionFieldPatch,
  InboxFieldPatch,
  ManualTransactionInput,
} from '@/lib/db';
import { Transaction, SplitDecision, ReviewItem, SplitwiseInboxItem } from '@/lib/types';
import { Bucket } from '@/lib/buckets';
import { impliedRate, toChargedCents } from '@/lib/fx';
import { usePlaidStore } from '@/stores/plaidStore';
import { useVacationStore } from '@/stores/vacationStore';
import { useAuthStore, SPLITWISE_WATERMARK_KEY } from '@/stores/authStore';

export { SPLITWISE_WATERMARK_KEY };

interface TransactionState {
  transactions: Transaction[];
  isLoading: boolean;
  review: ReviewItem[];
  merchantBuckets: Record<string, Bucket>;
  splitwiseInbox: SplitwiseInboxItem[];
  load: () => Promise<void>;
  refresh: () => Promise<void>;
  skip: (id: string) => Promise<void>;
  markSplit: (id: string) => Promise<void>;
  commitCombinedSplit: (decisions: SplitDecision[]) => Promise<void>;
  deleteSplit: (transactionId: string, splitwiseExpenseId: string) => Promise<void>;
  deleteCombinedSplit: (transactionIds: string[], splitwiseExpenseId: string) => Promise<void>;
  loadReview: () => Promise<void>;
  resolveReview: (transactionIds: string[]) => Promise<void>;
  acceptReview: (item: ReviewItem) => Promise<void>;
  rejectReview: (item: ReviewItem) => Promise<void>;
  setBucket: (ids: string[], bucket: Bucket) => Promise<void>;
  loadInbox: () => Promise<void>;
  syncSplitwiseInbox: () => Promise<void>;
  /**
   * Accept a Splitwise expense into History.
   *
   * `vacationId` omitted keeps the automatic rule below; passing it — `null`
   * included — is the caller's explicit choice and wins outright, so a picker
   * seeded from the group match can still be cleared back to "None".
   */
  acceptInboxItem: (item: SplitwiseInboxItem, bucket: Bucket, vacationId?: string | null) => Promise<void>;
  dismissInboxItem: (expenseId: string) => Promise<void>;
  editTransaction: (id: string, patch: TransactionFieldPatch) => Promise<void>;
  editInboxItem: (expenseId: string, patch: InboxFieldPatch) => Promise<void>;
  excludeTransaction: (id: string) => Promise<void>;
  restoreTransaction: (id: string) => Promise<void>;
  addManualTransaction: (input: ManualTransactionInput) => Promise<void>;
}

/**
 * Scale each friend's owed share by newAmount/oldAmount, in integer cents.
 *
 * Preserves the split's shape: an equal split stays equal at the new total and
 * a custom split keeps its proportions. The owner is deliberately excluded —
 * buildExpenseBody derives the owner's share as amount - sum(friendShares), so
 * the owner absorbs the rounding remainder exactly as everywhere else.
 *
 * Returns undefined when it cannot scale honestly (no friends, or an old
 * amount of zero, which has no meaningful ratio), which the caller passes
 * straight through to updateExpense as "split this equally".
 */
export function scaleFriendShares(
  shares: Record<string, number>,
  friendIds: string[],
  oldAmount: number,
  newAmount: number
): Record<string, number> | undefined {
  if (friendIds.length === 0 || oldAmount <= 0) return undefined;
  const ratio = newAmount / oldAmount;
  const out: Record<string, number> = {};
  for (const id of friendIds) {
    out[id] = Math.round((shares[id] ?? 0) * ratio * 100) / 100;
  }
  return out;
}

export const useTransactionStore = create<TransactionState>((set, get) => ({
  transactions: [],
  isLoading: false,
  review: [],
  merchantBuckets: {},
  splitwiseInbox: [],

  load: async () => {
    set({ isLoading: true });
    const [rows, merchantBuckets] = await Promise.all([
      getNewTransactions(),
      getMerchantBuckets(),
    ]);
    set({ transactions: rows, merchantBuckets, isLoading: false });
  },

  refresh: async () => {
    set({ isLoading: true });
    try {
      await useVacationStore.getState().reconcile();
      const activeVacationId = useVacationStore.getState().activeVacation?.id ?? null;
      const tokensAndCursors = await usePlaidStore.getState().getTokensAndCursors();
      for (const { id, access_token, cursor } of tokensAndCursors) {
        if (!access_token) continue;
        // First sync (no cursor): drain Plaid's historical backlog without
        // storing it, so only transactions made after connecting appear.
        const isFirstSync = cursor == null;
        let pageCursor = cursor ?? undefined;
        let hasMore = true;
        while (hasMore) {
          const res = await fetchTransactions(access_token, pageCursor);
          if (!isFirstSync) {
            const all = [...res.added, ...res.modified];
            // 1. Rekey pending → posted BEFORE inserting anything, so the posted row
            //    inherits status / vacation_id / split decision instead of arriving new.
            const consumed = new Set<string>();
            for (const tx of all) {
              if (!tx.pending_transaction_id) continue;
              const result = await rekeyTransaction(tx.pending_transaction_id, tx);
              if (result !== 'not_found') consumed.add(tx.pending_transaction_id);
            }
            // 2. Upsert. Rekeyed rows already carry the posted id, so INSERT OR IGNORE
            //    no-ops and the status-gated UPDATE leaves split rows alone.
            await upsertTransactions(all, activeVacationId);
            // 3. Delete removals, minus ids a rekey already consumed and minus ids that
            //    reappear in this page's added/modified — some institutions reuse the
            //    transaction id, and deleting there would drop the row we just kept.
            const addedIds = new Set(all.map((t) => t.transaction_id));
            const toRemove = res.removed
              .map((r) => r.transaction_id)
              .filter((rid) => !consumed.has(rid) && !addedIds.has(rid));
            await markTransactionsReversed(toRemove);
            await usePlaidStore.getState().saveCursor(id, res.next_cursor);
          }
          pageCursor = res.next_cursor;
          hasMore = res.has_more;
        }
        if (isFirstSync && pageCursor) {
          await usePlaidStore.getState().saveCursor(id, pageCursor);
        }
      }
      // Every bank synced, so whatever tripped ITEM_LOGIN_REQUIRED is gone (relinked
      // or removed). Without this the banner outlives the problem it reports.
      await usePlaidStore.getState().setNeedsReauth(false);
      await get().syncSplitwiseInbox();
      await get().load();
    } catch (err) {
      if (err instanceof WorkerError && err.code === 'ITEM_LOGIN_REQUIRED') {
        usePlaidStore.getState().setNeedsReauth(true);
      }
      set({ isLoading: false });
    }
  },

  skip: async (id) => {
    await updateTransactionStatus(id, 'skipped');
    set((s) => ({ transactions: s.transactions.filter((t) => t.id !== id) }));
  },

  markSplit: async (id) => {
    await updateTransactionStatus(id, 'split');
    set((s) => ({ transactions: s.transactions.filter((t) => t.id !== id) }));
  },

  commitCombinedSplit: async (decisions) => {
    // Persist all member rows + statuses atomically, then drop them from the list.
    await persistCombinedSplit(decisions);
    const ids = new Set(decisions.map((d) => d.transaction_id));
    set((s) => ({ transactions: s.transactions.filter((t) => !ids.has(t.id)) }));
  },

  deleteSplit: async (transactionId, splitwiseExpenseId) => {
    // Splitwise first: if it fails we make no local change, so the two stay in sync.
    try {
      await deleteExpense(splitwiseExpenseId);
    } catch (err) {
      if (err instanceof SplitwiseAuthError) {
        useAuthStore.getState().reportAuthFailure();
      }
      throw err;
    }
    await deleteSplitDecision(transactionId);
    await updateTransactionStatus(transactionId, 'new');
    await get().load();
  },

  deleteCombinedSplit: async (transactionIds, splitwiseExpenseId) => {
    // Delete the shared Splitwise expense once, then revert every member locally
    // in a single transaction so a failure can't leave the group half-reverted.
    try {
      await deleteExpense(splitwiseExpenseId);
    } catch (err) {
      if (err instanceof SplitwiseAuthError) {
        useAuthStore.getState().reportAuthFailure();
      }
      throw err;
    }
    await revertCombinedSplit(transactionIds);
    await get().load();
  },

  loadReview: async () => {
    const items = await getReviewTransactions();
    set({ review: items });
  },

  resolveReview: async (transactionIds) => {
    await clearReview(transactionIds);
    await get().loadReview();
  },

  /**
   * Apply what the bank reported.
   *
   * amount_changed: push the posted amount to the existing expense, keeping
   * the split's shape. reversed: delete the expense and the local rows.
   *
   * Throws SPLIT_NOT_PUSHED when the split's create is still queued — its
   * splitwise_expense_id is null, and there is nothing upstream to act on yet.
   */
  acceptReview: async (item) => {
    const expenseId = item.splitwise_expense_id;
    if (!expenseId) throw new Error('SPLIT_NOT_PUSHED');

    if (item.reason === 'reversed') {
      // Revert every member of the expense (not just the flagged ones), so no
      // sibling that posted normally is left pointing at a deleted expense —
      // then delete only the flagged rows outright. A sibling that posted
      // normally reverts to 'new' instead of being deleted.
      if (item.member_transaction_ids.length > 1) {
        await get().deleteCombinedSplit(item.member_transaction_ids, expenseId);
      } else {
        await get().deleteSplit(item.member_transaction_ids[0], expenseId);
      }
      await deleteTransactionsByPlaidIds(item.transaction_ids);
      await get().load();
      await get().loadReview();
      return;
    }

    const decision = await getSplitDecision(item.transaction_ids[0]);
    // An absent decision has no friends to preserve — pushing forward would
    // rewrite the expense as owner-only, silently removing every participant.
    if (!decision) throw new Error('SPLIT_DECISION_MISSING');

    // A split made in the receipt's currency is unaffected by what the bank
    // finally charged: the rupees owed are the same. Only the dollar side
    // moves, so nothing is pushed — pushing item.amount would overwrite a
    // rupee expense with dollars.
    if (decision.receipt_currency && decision.receipt_total) {
      const chargedCents = Math.round(item.amount * 100);
      const totalCents = Math.round(decision.receipt_total * 100);
      const shareCents = Math.round((decision.receipt_share ?? 0) * 100);
      await upsertSplitDecision({
        ...decision,
        charged_amount: item.amount,
        fx_rate: impliedRate(chargedCents, totalCents),
        amount_each: toChargedCents(shareCents, totalCents, chargedCents) / 100,
      });
      await clearReview(item.transaction_ids);
      await get().loadReview();
      await get().load();
      return;
    }

    const friendIds = decision.friend_ids;
    let friendShares: Record<string, number> | undefined;
    let groupId: string | undefined;
    try {
      const { shares, groupId: fetchedGroupId } = await getExpense(expenseId);
      friendShares = scaleFriendShares(
        shares,
        friendIds,
        item.amount_changed_from ?? 0,
        item.amount
      );
      groupId = fetchedGroupId ?? undefined;
    } catch {
      // Network or auth failure reading the current shares/group: fall back to
      // an equal split of the new total with no group. The user can still
      // correct either via Edit.
      friendShares = undefined;
      groupId = undefined;
    }

    try {
      await updateExpense(expenseId, {
        amount: item.amount,
        description: decision.description || item.merchant_name,
        currency: item.currency,
        currentUserId: useAuthStore.getState().user_id!,
        friendIds,
        friendShares,
        groupId,
      });
    } catch (err) {
      if (err instanceof SplitwiseAuthError) useAuthStore.getState().reportAuthFailure();
      throw err;
    }

    await clearReview(item.transaction_ids);
    await get().loadReview();
    await get().load();
  },

  /**
   * Decline what the bank reported and clear the row.
   *
   * amount_changed: restore the pre-posting amount so it matches the untouched
   * Splitwise expense again (revertReviewedAmount clears the review columns as
   * part of the same write). reversed: there is no amount to revert, so keep
   * the split exactly as it is and only clear the queue entry.
   */
  rejectReview: async (item) => {
    if (item.reason === 'amount_changed') {
      await revertReviewedAmount(item.transaction_ids);
    } else {
      await clearReview(item.transaction_ids);
    }
    await get().loadReview();
    await get().load();
  },

  // Takes a list because a combined split is one row over several
  // transactions, and re-tagging it moves every member.
  setBucket: async (ids, bucket) => {
    try {
      for (const id of ids) await setTransactionBucket(id, bucket);
    } finally {
      // Reload regardless of success or a mid-loop failure, so a partial
      // write (some ids succeeded before one threw) is reflected in the UI
      // instead of silently showing stale data for a row that's now
      // actually mixed.
      await get().load();
    }
  },

  loadInbox: async () => {
    set({ splitwiseInbox: await getSplitwiseInbox() });
  },

  /**
   * Pull friend-paid Splitwise expenses since the last watermark.
   *
   * Every failure is swallowed: this runs at the tail of the Plaid refresh,
   * and a Splitwise outage or an expired Splitwise session must not cost the
   * user their Plaid sync. The watermark only advances on a clean pass, so a
   * failed pull is retried in full next time rather than skipping a window.
   */
  syncSplitwiseInbox: async () => {
    const myUserId = useAuthStore.getState().user_id;
    if (!myUserId) return;

    const startedAt = new Date().toISOString();
    try {
      const watermark = await AsyncStorage.getItem(SPLITWISE_WATERMARK_KEY);
      // First run: record where we are and import nothing, mirroring the Plaid
      // first-sync behaviour of draining the backlog without storing it.
      if (!watermark) {
        await AsyncStorage.setItem(SPLITWISE_WATERMARK_KEY, startedAt);
        return;
      }

      const expenses = await getExpensesUpdatedAfter(watermark);
      for (const expense of expenses) {
        const local = await getLocalExpenseState(String(expense.id));
        const action = decideInboxAction(expense, myUserId, local);
        if (action.kind === 'offer') await upsertInboxItem(action.item);
        else if (action.kind === 'update') await updateImportedExpense(action.item);
        // No tombstone: the expense is gone upstream, so it can never be
        // re-offered and a marker would only accumulate.
        else if (action.kind === 'remove') await deleteImportedExpense(String(expense.id), false);
      }
      await AsyncStorage.setItem(SPLITWISE_WATERMARK_KEY, startedAt);
      await get().loadInbox();
      useAuthStore.getState().reportAuthSuccess();
    } catch (err) {
      // Any other error is intentionally quiet: a Splitwise outage should not
      // nag a user who was only pulling to refresh their Plaid transactions.
      if (err instanceof SplitwiseAuthError) {
        useAuthStore.getState().reportAuthFailure();
      }
    }
  },

  acceptInboxItem: async (item, bucket, vacationId) => {
    const active = useVacationStore.getState().activeVacation;
    // A null group must never match a vacation with no group — that would
    // sweep every ordinary expense into the trip.
    const derived =
      active && active.splitwise_group_id && item.group_id === active.splitwise_group_id
        ? active.id
        : null;
    const finalVacationId = vacationId === undefined ? derived : vacationId;
    await acceptSplitwiseExpense(item, bucket, finalVacationId);
    set((s) => ({ splitwiseInbox: s.splitwiseInbox.filter((i) => i.expense_id !== item.expense_id) }));
  },

  dismissInboxItem: async (expenseId) => {
    await dbDismissInboxItem(expenseId);
    set((s) => ({ splitwiseInbox: s.splitwiseInbox.filter((i) => i.expense_id !== expenseId) }));
  },

  editTransaction: async (id, patch) => {
    await updateTransactionFields(id, patch);
    await get().load();
  },

  editInboxItem: async (expenseId, patch) => {
    await updateInboxItemFields(expenseId, patch);
    await get().loadInbox();
  },

  excludeTransaction: async (id) => {
    await dbExcludeTransaction(id);
    set((s) => ({ transactions: s.transactions.filter((t) => t.id !== id) }));
  },

  restoreTransaction: async (id) => {
    await dbRestoreTransaction(id);
    await get().load();
  },

  addManualTransaction: async (input) => {
    await dbCreateManualTransaction(input);
    await get().load();
  },
}));
