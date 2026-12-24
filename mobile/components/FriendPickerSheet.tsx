// mobile/components/FriendPickerSheet.tsx
import { forwardRef, memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import {
  BottomSheetModal,
  BottomSheetTextInput,
  BottomSheetFlatList,
  BottomSheetFooter,
  type BottomSheetFooterProps,
} from '@gorhom/bottom-sheet';
import { Ionicons } from '@expo/vector-icons';
import { useFriendStore } from '@/stores/friendStore';
import { useAuthStore } from '@/stores/authStore';
import { useTransactionStore } from '@/stores/transactionStore';
import { useGroupStore } from '@/stores/groupStore';
import { getSplitDecision, upsertSplitDecision, enqueueOp } from '@/lib/db';
import { updateExpense, getExpense, buildExpenseBody, SplitwiseAuthError } from '@/lib/splitwise';
import { flushQueue } from '@/lib/splitwiseQueue';
import { SplitwiseFriend, SplitwiseGroup, Transaction, SplitDecision } from '@/lib/types';
import { useToast } from '@/components/ToastProvider';
import { Colors, Radius, Shadow, Spacing, merchantColor } from '@/lib/theme';
import { OWNER_FALLBACK_ID, ReceiptItem, computeReceiptShares, toFriendShares } from '@/lib/receipt';
import { computeShareSplit, toShareFriendAmounts } from '@/lib/shares';
import { scanReceipt } from '@/lib/receiptScan';
import { formatDayLabel } from '@/lib/date';
import { generateId } from '@/lib/id';
import { convertCharge, formatRate, impliedRate, isForeignReceipt, toChargedCents } from '@/lib/fx';
import { currencySymbol, formatMoney, parseAmount } from '@/lib/money';
import { ReceiptCapture } from '@/components/ReceiptCapture';
import { ReceiptItemRow, ReceiptParticipant } from '@/components/ReceiptItemRow';
import { ReceiptSummary } from '@/components/ReceiptSummary';
import { CurrencyToggle } from '@/components/CurrencyToggle';
import { RupeeTotalField } from '@/components/RupeeTotalField';
import { FxSummary } from '@/components/FxSummary';
import { useRateLookup, useReceiptMatch } from '@/hooks/useReceiptMatch';
import { useSheetFooterInset } from '@/hooks/useSheetFooterInset';

type SplitMode = 'equal' | 'custom' | 'shares' | 'receipt';
type ReceiptStage = 'capture' | 'assign';
const STEP = 0.5;
const RUPEE_STEP = 10;

function summarizeMerchants(members: Transaction[]): string {
  const names = members.map((m) => m.merchant_name);
  if (names.length <= 2) return names.join(', ');
  return `${names[0]}, ${names[1]} +${names.length - 2}`;
}

interface Props {
  transaction: Transaction | null;
  combineTransactions?: Transaction[]; // when present, this is a combined split
  mode?: 'create' | 'edit';
  editDecision?: SplitDecision | null;
  // Changes each time the host presents the sheet, so the pre-fill effect
  // re-runs on every open — even when re-editing the same transaction after
  // dismissing without saving (otherwise stale uncommitted edits would linger).
  openToken?: number;
  // `owedByOthers` is preformatted, and given only when the split is not in the
  // charge's currency — `amountEach` is always in the charge's.
  onSuccess: (amountEach: number, owedByOthers?: string) => void;
  groupId?: string;
  groupMemberIds?: string[];
}

export const FriendPickerSheet = forwardRef<BottomSheetModal, Props>(
  ({ transaction, combineTransactions, mode = 'create', editDecision, openToken, onSuccess, groupId, groupMemberIds }, ref) => {
    const { friends, isLoading } = useFriendStore();
    const { groups } = useGroupStore();
    const loadGroups = useGroupStore((s) => s.load);
    const user_id = useAuthStore((s) => s.user_id);
    const markSplit = useTransactionStore((s) => s.markSplit);
    const commitCombinedSplit = useTransactionStore((s) => s.commitCombinedSplit);
    const { onFooterLayout, bottomInset, contentPaddingBottom } = useSheetFooterInset();

    const members = useMemo(
      () =>
        combineTransactions && combineTransactions.length > 0
          ? combineTransactions
          : transaction
          ? [transaction]
          : [],
      [combineTransactions, transaction]
    );
    const isCombine = (combineTransactions?.length ?? 0) > 0;
    const totalAmount = useMemo(() => members.reduce((s, t) => s + t.amount, 0), [members]);
    const currency = members[0]?.currency ?? 'USD';

    const [title, setTitle] = useState('');

    const [selected, setSelected] = useState<Set<string>>(new Set());
    const [friendTab, setFriendTab] = useState<'friends' | 'groups'>('friends');
    const [pickedGroup, setPickedGroup] = useState<SplitwiseGroup | null>(null);
    const [query, setQuery] = useState('');
    const [submitting, setSubmitting] = useState(false);
    const [splitMode, setSplitMode] = useState<SplitMode>('equal');
    const [customAmounts, setCustomAmounts] = useState<Record<string, number>>({});
    const [shareCounts, setShareCounts] = useState<Record<string, number>>({});
    const [receiptStage, setReceiptStage] = useState<ReceiptStage>('capture');
    const [scanning, setScanning] = useState(false);
    const [items, setItems] = useState<ReceiptItem[]>([]);
    const [taxCents, setTaxCents] = useState(0);
    const [tipCents, setTipCents] = useState(0);
    const [roundOffCents, setRoundOffCents] = useState(0);
    const [printedTotalCents, setPrintedTotalCents] = useState<number | null>(null);
    const [receiptDate, setReceiptDate] = useState<string | null>(null);
    // Rupee total typed for a split without a receipt; null until edited, while
    // it is the charge converted (or, when editing, the saved total).
    const [typedTotalCents, setTypedTotalCents] = useState<number | null>(null);
    // False while the custom amounts are still the equal split they were
    // seeded with, and so may follow the total as it is typed.
    const customEditedRef = useRef(false);
    // null until a scan or the user says; see `receiptCurrency` below.
    const [chosenCurrency, setChosenCurrency] = useState<string | null>(null);
    // The exact receipt/charge pairing the user vouched for. Storing the
    // pairing rather than a flag means editing the receipt asks again.
    const [confirmedPair, setConfirmedPair] = useState<string | null>(null);
    const [useReceiptTotal, setUseReceiptTotal] = useState(false);
    const autoToggledRef = useRef(false);
    // Latches so the Groups tab's lazy load (see showGroupsTab below) fires at
    // most once per open, even if the user flips between Friends and Groups
    // repeatedly — the store is cache-first, so a refetch on every tap would
    // be wasted network, not a correctness issue, but it's still pointless.
    const groupsLoadedRef = useRef(false);
    const toast = useToast();

    // Receipt-mode state is never loaded from a persisted edit decision (see
    // getExpense below — it only reconstructs friend shares, not items/tax/
    // tip), so it must reset on every open regardless of create vs. edit,
    // unlike selected/customAmounts/splitMode which the effect below re-fills.
    //
    // This reset runs during RENDER (not as a useEffect), deliberately. If it
    // ran as an effect instead, it would sit in the same commit's effect-flush
    // as the reconciliation auto-toggle effect further down — and that effect
    // closes over *this render's* `items`/`receiptDeltaCents`, computed from
    // the *previous* session's (not-yet-reset) items, while `autoToggledRef`
    // would already have been synchronously cleared by the earlier-declared
    // reset effect. That combination (stale positive delta + freshly-cleared
    // latch, both visible in the same pass) let a brand-new, unscanned sheet
    // inherit `useReceiptTotal: true` from the session that was just closed.
    // A render-phase update avoids the two-effects-same-stale-closure window
    // entirely: React discards this in-progress render and restarts the
    // component synchronously with the reset state before committing or
    // running ANY effect for this commit, so every effect that runs afterward
    // — including the auto-toggle effect — only ever observes already-reset
    // state for a new `openToken`. This is the state-adjustment-during-render
    // pattern the React docs use for a getDerivedStateFromProps replacement.
    function resetReceiptDetails() {
      setRoundOffCents(0);
      setPrintedTotalCents(null);
      setReceiptDate(null);
      setChosenCurrency(null);
      setTypedTotalCents(null);
      setConfirmedPair(null);
    }
    const [resetOpenToken, setResetOpenToken] = useState(openToken);
    if (openToken !== resetOpenToken) {
      setResetOpenToken(openToken);
      setReceiptStage('capture');
      setScanning(false);
      setItems([]);
      setTaxCents(0);
      setTipCents(0);
      resetReceiptDetails();
      setUseReceiptTotal(false);
      autoToggledRef.current = false;
      setShareCounts({});
      setFriendTab('friends');
      setPickedGroup(null);
      groupsLoadedRef.current = false;
    }

    useEffect(() => {
      if (mode !== 'edit' || !editDecision) {
        // Reset so an edit session's pre-fill never leaks into a later create.
        setSelected(new Set());
        setCustomAmounts({});
        setShareCounts({});
        setSplitMode('equal');
        return;
      }
      setSelected(new Set(editDecision.friend_ids));
      let ignored = false;
      (async () => {
        try {
          // Non-null: Task 14 made the *create* path local-first, so a
          // SplitDecision can now genuinely have a null splitwise_expense_id
          // while its create is still queued. The edit/update path is left
          // remote-first, unconverted, as a deliberate, documented gap — so
          // this assertion can be unsound for a split that hasn't pushed yet.
          // A real guard (block editing, or reroute into the queue) belongs
          // to whichever task closes that gap, not this one.
          const { shares, groupId: expenseGroupId } = await getExpense(editDecision.splitwise_expense_id!);
          if (ignored) return;
          // Carry the expense's own group forward: the save path rebuilds the
          // whole body, so a group we don't re-send is a group the expense loses.
          if (expenseGroupId) {
            setPickedGroup(
              useGroupStore.getState().groups.find((g) => g.id === expenseGroupId)
                // The group may not be in the cache yet; a name-less stand-in
                // still carries the id through the save.
                ?? { id: expenseGroupId, name: 'Group', member_ids: [], member_names: [] }
            );
          }
          const amounts: Record<string, number> = {};
          editDecision.friend_ids.forEach((fid) => {
            amounts[fid] = shares[fid] ?? 0;
          });
          setCustomAmounts(amounts);
          customEditedRef.current = true;
          // Equal vs. custom is decided from the friends' shares only; the owner
          // absorbs any rounding remainder, so an equal split where the owner's
          // share differs by cents is still correctly detected as equal. The
          // tradeoff: a custom split whose friend shares happen to be equal
          // (unequal owner share) reads as equal and re-equalizes on a no-op save.
          const vals = Object.values(amounts);
          const allEqual = vals.length === 0 || vals.every((v) => Math.abs(v - vals[0]) < 0.005);
          setSplitMode(allEqual ? 'equal' : 'custom');
        } catch {
          // Network/auth failure: keep friends selected, default to equal split.
          if (!ignored) setSplitMode('equal');
        }
      })();
      return () => {
        ignored = true;
      };
      // Re-run on every open (openToken) and when the edited transaction changes.
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [mode, editDecision?.transaction_id, openToken]);

    // Pre-fill the title on every open: stored description for edits, a merchant
    // summary for combined splits, otherwise the single transaction's merchant.
    useEffect(() => {
      if (mode === 'edit' && editDecision) {
        setTitle(editDecision.description || members[0]?.merchant_name || '');
      } else if (isCombine) {
        setTitle(summarizeMerchants(members));
      } else {
        setTitle(members[0]?.merchant_name || '');
      }
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [openToken]);

    const filtered = useMemo(() => {
      const q = query.trim().toLowerCase();
      const base = q ? friends.filter((f) => f.display_name.toLowerCase().includes(q)) : friends;
      if (!groupMemberIds || groupMemberIds.length === 0) return base;
      const memberSet = new Set(groupMemberIds);
      return [...base].sort((a, b) => Number(memberSet.has(b.id)) - Number(memberSet.has(a.id)));
    }, [friends, query, groupMemberIds]);

    const filteredGroups = useMemo(() => {
      const q = query.trim().toLowerCase();
      return q ? groups.filter((g) => g.name.toLowerCase().includes(q)) : groups;
    }, [groups, query]);

    const selectedFriends = useMemo(
      () => friends.filter((f) => selected.has(f.id)),
      [friends, selected]
    );

    // Stable so memoized EqualRows only re-render when their own selection flips.
    const toggle = useCallback((id: string) => {
      setSelected((prev) => {
        const next = new Set(prev);
        next.has(id) ? next.delete(id) : next.add(id);
        return next;
      });
    }, []);

    // Picking a group ticks everyone in it who is also a friend (Splitwise can
    // return group members the user has no friendship with), records the group
    // so group_id rides along on the expense, and returns to the Friends tab
    // where the per-person shares are visible.
    const pickGroup = useCallback((group: SplitwiseGroup) => {
      const friendIds = new Set(friends.map((f) => f.id));
      setSelected(new Set(group.member_ids.filter((id) => friendIds.has(id))));
      setPickedGroup(group);
      setFriendTab('friends');
      setQuery('');
    }, [friends]);

    // Clearing the chip drops group_id only — the selection stays, since the
    // people are usually still the point.
    const clearGroup = useCallback(() => setPickedGroup(null), []);

    // Receipt math (Task 6). These must run unconditionally, alongside the
    // CTA-state hooks below, before the bail-out further down.
    const ownerId = user_id ?? OWNER_FALLBACK_ID;
    const friendIdsOrdered = useMemo(() => selectedFriends.map((f) => f.id), [selectedFriends]);
    const receiptParticipants: ReceiptParticipant[] = useMemo(
      () => [{ id: ownerId, label: 'You' }, ...selectedFriends.map((f) => ({ id: f.id, label: f.display_name }))],
      [ownerId, selectedFriends]
    );
    const receipt = useMemo(
      () => computeReceiptShares({ ownerId, friendIds: friendIdsOrdered, items, taxCents, tipCents, roundOffCents }),
      [ownerId, friendIdsOrdered, items, taxCents, tipCents, roundOffCents]
    );
    const chargedCents = Math.round(totalAmount * 100);

    // --- Split in rupees on a dollar charge ---
    // `foreign` is what the split is denominated in when that happens. Its
    // total comes from the receipt if items were entered, else from what was
    // typed, else from the split as saved (while editing) or the charge
    // converted at the day's rate. It applies in every
    // mode, so "Equal" on a rupee receipt splits rupees.
    const saved = mode === 'edit' && editDecision?.receipt_currency ? editDecision : null;
    const savedTotalCents = Math.round((saved?.receipt_total ?? 0) * 100);
    const receiptCurrency = chosenCurrency ?? saved?.receipt_currency ?? 'USD';
    const isForeign = !isCombine && isForeignReceipt(receiptCurrency, currency);
    const hasItems = items.length > 0;
    const enteredTotalCents = receipt.enteredItemsTotalCents + taxCents + tipCents + roundOffCents;
    // Unchanged since it was saved, so already vetted.
    const vetted =
      isForeign && !hasItems && (typedTotalCents ?? savedTotalCents) === savedTotalCents ? saved : null;
    const lookup = useRateLookup({
      enabled: isForeign,
      charge: members[0],
      receiptCurrency,
      receiptDate,
      typed: !hasItems,
      saved: vetted,
    });
    const { reference } = lookup;
    // Not in receipt mode, where the items are about to supply the total.
    const convertedTotalCents =
      isForeign && !hasItems && !saved && typedTotalCents === null && splitMode !== 'receipt' && reference
        ? convertCharge(chargedCents, reference)
        : 0;
    const manualTotalCents = typedTotalCents ?? (savedTotalCents || convertedTotalCents);
    const foreignTotalCents = !isForeign ? 0 : hasItems ? enteredTotalCents : manualTotalCents;
    const foreign = foreignTotalCents > 0
      ? { currency: receiptCurrency, totalCents: foreignTotalCents }
      : null;
    // Rupees chosen but no amount yet (converting, or no rate to be had). The dollar charge must not stand in for
    // it: $18.42 is not ₹18.42.
    const totalMissing = isForeign && !foreign;
    const splitCurrency = isForeign ? receiptCurrency : currency;
    const amountStep = splitCurrency === 'INR' ? RUPEE_STEP : STEP;

    const match = useReceiptMatch({
      charge: members[0],
      receiptTotalCents: foreignTotalCents,
      typed: !hasItems,
      saved: vetted,
      lookup,
    });
    const pair = `${members[0]?.id}:${chargedCents}:${foreignTotalCents}`;
    const matchBlocked =
      match.status === 'checking' || (match.status === 'confirm' && confirmedPair !== pair);
    const shareCents = useMemo(
      () => computeShareSplit({
        totalCents: isForeign ? foreignTotalCents : chargedCents,
        ownerId,
        friendIds: friendIdsOrdered,
        counts: shareCounts,
      }),
      [isForeign, foreignTotalCents, chargedCents, ownerId, friendIdsOrdered, shareCounts]
    );
    // `chargedCents` is the bank-charged amount, independent of
    // `effectiveTotal` below (which itself depends on `useReceiptTotal`) —
    // this is what ReceiptSummary reconciles the receipt total against.
    const receiptDeltaCents = chargedCents - receipt.receiptTotalCents;
    const effectiveTotal = isForeign
      ? foreignTotalCents / 100
      : splitMode === 'receipt' && useReceiptTotal ? receipt.receiptTotalCents / 100 : totalAmount;

    // The conversion lands after rupees were chosen, so untouched custom
    // amounts have to follow it.
    useEffect(() => {
      if (convertedTotalCents > 0 && !customEditedRef.current) seedCustomAmounts(convertedTotalCents);
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [convertedTotalCents]);

    // Drop assignee ids that no longer correspond to a selected friend (or the
    // owner) whenever the friend selection changes, so a deselected friend's
    // items don't silently keep charging them.
    useEffect(() => {
      const valid = new Set([ownerId, ...friendIdsOrdered]);
      setItems((prev) => {
        let dirty = false;
        const next = prev.map((it) => {
          const kept = it.assignees.filter((a) => valid.has(a));
          const heldUnits = Object.entries(it.units ?? {});
          const keptUnits = heldUnits.filter(([id]) => valid.has(id));
          if (kept.length === it.assignees.length && keptUnits.length === heldUnits.length) return it;
          dirty = true;
          // A removed friend's units go back to "left to assign".
          return { ...it, assignees: kept, ...(it.units ? { units: Object.fromEntries(keptUnits) } : {}) };
        });
        return dirty ? next : prev; // identity-stable when nothing changed, so `receipt`'s memo doesn't re-run needlessly
      });
    }, [ownerId, friendIdsOrdered]);

    // Reconciliation auto-toggle: if the itemized receipt total ends up more
    // than a cent above the bank-charged amount, default to charging the
    // receipt total once (the owner otherwise silently eats the difference).
    // Fires only once per open/scan; after that the user's manual toggle wins.
    // `items.length > 0` is a belt-and-suspenders guard (the primary defense
    // against firing on stale/pre-reset data is the render-phase reset above,
    // which guarantees `items` is already [] for any effect in a fresh
    // open's first committed render) — real items are required for a
    // trustworthy receipt total in the first place, since an empty receipt
    // can only show a negative delta if tax/tip alone exceed the charge.
    useEffect(() => {
      if (!isForeign && items.length > 0 && receiptDeltaCents < -1 && !autoToggledRef.current) {
        autoToggledRef.current = true;
        setUseReceiptTotal(true);
      }
    }, [isForeign, items.length, receiptDeltaCents]);

    // Derived CTA state is computed here (before the bail-out below) because
    // the footer's useCallback is a hook and needs it, and every hook must
    // run unconditionally before an early return.
    const totalCents = Math.round(effectiveTotal * 100);
    const n = selected.size + 1;
    const equalShareCents = selected.size > 0 ? Math.floor(totalCents / n) : 0;

    const friendCents = (id: string): number =>
      splitMode === 'shares'
        ? shareCents[id] ?? 0
        : splitMode === 'receipt'
        ? receipt.totalPerParticipantCents[id] ?? 0
        : splitMode === 'custom'
        ? Math.round((customAmounts[id] ?? 0) * 100)
        : equalShareCents;
    const friendTotalCents =
      splitMode === 'equal'
        ? equalShareCents * selected.size
        : friendIdsOrdered.reduce((s, id) => s + friendCents(id), 0);

    const ownerShareCents = totalCents - friendTotalCents;
    const isOverBudget = ownerShareCents < -1;

    // What a share comes to on the card. The owner takes what the friends'
    // rounded equivalents leave, so together they equal the charge exactly.
    const friendChargedCents = (id: string) =>
      foreign ? toChargedCents(friendCents(id), foreign.totalCents, chargedCents) : 0;
    const ownerChargedCents =
      chargedCents - friendIdsOrdered.reduce((s, id) => s + friendChargedCents(id), 0);
    // " · $7.10" beside a rupee amount; nothing on ordinary splits.
    const chargedNote = (cents: number) => (foreign ? ` · ${formatMoney(cents, currency)}` : '');
    const receiptBlocked =
      splitMode === 'receipt' &&
      (receiptStage === 'capture' || scanning || items.length === 0 || receipt.unassignedItemIds.length > 0);
    // Every count at zero apportions nothing; submitting would create a
    // $0-to-everyone expense.
    const sharesBlocked =
      splitMode === 'shares' &&
      [ownerId, ...friendIdsOrdered].every((id) => (shareCounts[id] ?? 1) <= 0);
    const ctaDisabled =
      selected.size === 0 || submitting || isOverBudget || title.trim() === '' ||
      receiptBlocked || sharesBlocked || totalMissing || matchBlocked;

    // The footer is rendered by the sheet as a component type, so whenever
    // `renderFooter`'s identity changes the whole footer subtree remounts.
    // That forces a narrow dep list — which would otherwise leave the CTA
    // holding a stale `handleAddToSplitwise` (stale title/customAmounts/
    // splitMode) whenever those change without flipping `ctaDisabled`.
    // Routing the press through a ref keeps the handler current without
    // widening the deps.
    const submitRef = useRef<() => void>(() => {});

    const renderFooter = useCallback(
      // The footer style is opaque so list rows scrolling under the pinned
      // footer don't show through in the gaps beside the button.
      (footerProps: BottomSheetFooterProps) => (
        <BottomSheetFooter {...footerProps} bottomInset={bottomInset} style={styles.footer}>
          <View testID="picker-footer" onLayout={onFooterLayout}>
            <Pressable
              style={({ pressed }) => [
                styles.addBtn,
                ctaDisabled && styles.addBtnDisabled,
                pressed && !ctaDisabled && styles.addBtnPressed,
              ]}
              onPress={() => submitRef.current()}
              disabled={ctaDisabled}
              accessibilityRole="button"
              accessibilityLabel="Add split to Splitwise"
            >
              {submitting ? (
                <ActivityIndicator color={Colors.textInverse} />
              ) : (
                <>
                  <Ionicons
                    name="checkmark-circle-outline"
                    size={18}
                    color={ctaDisabled ? Colors.textTertiary : Colors.textInverse}
                    style={{ marginRight: 6 }}
                  />
                  <Text style={[styles.addBtnText, ctaDisabled && styles.addBtnTextDisabled]}>
                    {mode === 'edit' ? 'Save changes' : 'Add to Splitwise'}
                  </Text>
                </>
              )}
            </Pressable>
          </View>
        </BottomSheetFooter>
      ),
      // eslint-disable-next-line react-hooks/exhaustive-deps
      [ctaDisabled, submitting, mode, bottomInset, onFooterLayout]
    );

    // Every hook must run before this bail-out, or the render that first
    // supplies a transaction adds hooks the previous render didn't have and
    // React throws "rendered more hooks than during the previous render" —
    // which unmounts the whole tree (blank screen) on tapping Split.
    if (members.length === 0) return null;

    // Groups are loaded lazily, on first switch to the Groups tab, not on
    // mount — the picker is mounted unconditionally by several screens
    // (Transactions, History, vacation detail) whether or not it's ever
    // opened, let alone switched to Groups. The vacation detail screen also
    // loads groups itself, gated on `canEditGroup`; a mount-time load here
    // would bypass that gate and double-fetch. The store is cache-first, so
    // the cached list (if any) still renders instantly on this first switch.
    function showGroupsTab() {
      setFriendTab('groups');
      if (!groupsLoadedRef.current) {
        groupsLoadedRef.current = true;
        void loadGroups();
      }
    }

    function seedCustomAmounts(fromTotalCents: number) {
      const baseShareCents = Math.floor(fromTotalCents / n);
      const amounts: Record<string, number> = {};
      selectedFriends.forEach((f) => {
        amounts[f.id] = baseShareCents / 100;
      });
      setCustomAmounts(amounts);
      customEditedRef.current = false;
    }

    function switchToCustom() {
      seedCustomAmounts(totalCents);
      setSplitMode('custom');
    }

    // Amounts typed in one currency mean nothing in the other, so they start
    // over rather than being reinterpreted.
    function changeCurrency(next: string) {
      if (next === receiptCurrency) return;
      setChosenCurrency(next);
      // Converts afresh, rather than bringing back an earlier typed total.
      setTypedTotalCents(null);
      const nextTotalCents = !isForeignReceipt(next, currency)
        ? chargedCents
        : hasItems ? enteredTotalCents : savedTotalCents;
      seedCustomAmounts(nextTotalCents);
    }

    function changeTypedTotal(cents: number) {
      setTypedTotalCents(cents);
      if (!customEditedRef.current) seedCustomAmounts(cents);
    }

    // Seeds every participant at one share, so the mode opens as an equal
    // split and is adjusted from there.
    function switchToShares() {
      const counts: Record<string, number> = { [ownerId]: 1 };
      selectedFriends.forEach((f) => { counts[f.id] = 1; });
      setShareCounts(counts);
      setSplitMode('shares');
    }

    function adjustShareCount(id: string, delta: number) {
      setShareCounts((prev) => ({
        ...prev,
        [id]: Math.max(0, (prev[id] ?? 1) + delta),
      }));
    }

    function commitShareCount(id: string, value: number) {
      setShareCounts((prev) => ({ ...prev, [id]: Math.max(0, Math.floor(value)) }));
    }

    function switchToReceipt() {
      setSplitMode('receipt');
      setReceiptStage(items.length > 0 ? 'assign' : 'capture');
    }

    function addReceiptItem() {
      setItems((prev) => [
        ...prev,
        { id: generateId('ritem'), name: '', priceCents: 0, assignees: [] },
      ]);
    }

    // These are deliberately functional setState updaters keyed by
    // itemId, NOT closures over the `items` variable in scope — ReceiptItemRow
    // is memoized with a comparator that ignores callback identity, so a
    // memoized row may invoke whatever closure it last rendered with. Keying
    // off `prev` + itemId makes that safe regardless of which render's
    // closure actually runs.
    function updateReceiptItemName(itemId: string, name: string) {
      setItems((prev) => prev.map((it) => (it.id === itemId ? { ...it, name } : it)));
    }

    function updateReceiptItemPriceCents(itemId: string, priceCents: number) {
      setItems((prev) => prev.map((it) => (it.id === itemId ? { ...it, priceCents } : it)));
    }

    function deleteReceiptItem(itemId: string) {
      setItems((prev) => prev.filter((it) => it.id !== itemId));
    }

    function updateReceiptItemAssignees(itemId: string, assignees: string[]) {
      setItems((prev) => prev.map((it) => (it.id === itemId ? { ...it, assignees } : it)));
    }

    function toggleReceiptItemByCount(itemId: string, byCount: boolean) {
      setItems((prev) => prev.map((it) => (it.id === itemId ? { ...it, units: byCount ? {} : undefined } : it)));
    }

    function updateReceiptItemUnits(itemId: string, participantId: string, count: number) {
      setItems((prev) =>
        prev.map((it) => (it.id === itemId ? { ...it, units: { ...it.units, [participantId]: count } } : it))
      );
    }

    function updateReceiptItemQuantity(itemId: string, quantity: number) {
      setItems((prev) => prev.map((it) => (it.id === itemId ? { ...it, quantity } : it)));
    }

    async function runReceiptScan(source: 'camera' | 'library') {
      setScanning(true);
      try {
        const outcome = await scanReceipt(source);
        if (outcome.status === 'ok') {
          const seeded: ReceiptItem[] = outcome.receipt.items.map((it) => ({
            id: generateId('ritem'),
            name: it.name,
            priceCents: it.price_cents,
            quantity: it.quantity,
            assignees: [],
          }));
          setItems(seeded);
          setTaxCents(outcome.receipt.tax_cents);
          setTipCents(outcome.receipt.tip_cents);
          setRoundOffCents(outcome.receipt.round_off_cents ?? 0);
          setPrintedTotalCents(outcome.receipt.total_cents);
          setReceiptDate(outcome.receipt.date ?? null);
          setChosenCurrency(outcome.receipt.currency ?? 'USD');
          setReceiptStage('assign');
        } else if (outcome.status === 'failed') {
          toast.show(
            outcome.reason === 'parse'
              ? "Couldn't read that receipt. Enter items manually."
              : outcome.reason === 'network'
              ? 'Network error scanning the receipt. Enter items manually.'
              : "Couldn't process that photo. Enter items manually.",
            'error'
          );
          setReceiptStage('assign');
        }
        // cancelled: stay on the capture stage, nothing to do.
      } finally {
        setScanning(false);
      }
    }

    function handleRetakePhoto() {
      setItems([]);
      setTaxCents(0);
      setTipCents(0);
      resetReceiptDetails();
      setUseReceiptTotal(false);
      autoToggledRef.current = false;
      setReceiptStage('capture');
    }

    function adjustAmount(id: string, delta: number) {
      customEditedRef.current = true;
      setCustomAmounts((prev) => {
        const current = prev[id] ?? 0;
        const next = Math.max(0, Math.round((current + delta) * 100) / 100);
        return { ...prev, [id]: next };
      });
    }

    function commitAmount(id: string, value: number) {
      // Merely focusing a field and leaving it is not an edit.
      if (value !== (customAmounts[id] ?? 0)) customEditedRef.current = true;
      setCustomAmounts((prev) => ({ ...prev, [id]: value }));
    }

    async function handleAddToSplitwise() {
      if (ctaDisabled) return;
      setSubmitting(true);
      const friendIds = selectedFriends.map((f) => f.id);
      const friendNames = selectedFriends.map((f) => f.display_name);
      const desc = title.trim();
      const shares =
        splitMode === 'receipt'
          ? { friendShares: toFriendShares(receipt, ownerId) }
          : splitMode === 'shares'
          ? { friendShares: toShareFriendAmounts(shareCents, ownerId) }
          : splitMode === 'custom'
          ? { friendShares: customAmounts }
          : {};
      const expenseCurrency = foreign?.currency ?? currency;
      // Null rather than absent, so re-saving a split in the charge's own
      // currency clears what an earlier rupee version of it left behind.
      const receiptRecord = {
        receipt_currency: foreign?.currency ?? null,
        receipt_total: foreign ? foreign.totalCents / 100 : null,
        receipt_share: foreign ? ownerShareCents / 100 : null,
        charged_amount: foreign ? totalAmount : null,
        fx_rate: foreign ? impliedRate(chargedCents, foreign.totalCents) : null,
        reference_fx_rate: foreign ? reference?.rate ?? null : null,
        reference_fx_date: foreign ? reference?.date ?? null : null,
      };
      const owedByOthers = foreign ? formatMoney(friendTotalCents, foreign.currency) : undefined;
      const succeed = (amountEach: number) =>
        owedByOthers ? onSuccess(amountEach, owedByOthers) : onSuccess(amountEach);
      try {
        // A group picked here wins over the vacation's linked group.
        const effectiveGroupId = pickedGroup?.id ?? groupId;
        if (mode === 'edit' && editDecision) {
          // Non-null: Task 14 made the *create* path local-first, so a
          // SplitDecision can now genuinely have a null splitwise_expense_id
          // while its create is still queued. The edit/update path is left
          // remote-first, unconverted, as a deliberate, documented gap — so
          // this assertion can be unsound for a split that hasn't pushed yet.
          // A real guard (block editing, or reroute into the queue) belongs
          // to whichever task closes that gap, not this one.
          const updated = await updateExpense(editDecision.splitwise_expense_id!, {
            amount: effectiveTotal,
            description: desc,
            currency: expenseCurrency,
            currentUserId: user_id!,
            friendIds,
            groupId: effectiveGroupId,
            ...shares,
          });
          const amount_each = foreign ? ownerChargedCents / 100 : updated.amount_each;
          for (const t of members) {
            await upsertSplitDecision({
              // Reuse the loaded decision's id for its own row; other members
              // conflict on transaction_id so their generated id is ignored.
              id: t.id === editDecision.transaction_id ? editDecision.id : `${t.id}-${Date.now()}`,
              transaction_id: t.id,
              splitwise_expense_id: editDecision.splitwise_expense_id,
              friend_ids: friendIds,
              friend_names: friendNames,
              amount_each,
              created_at: editDecision.created_at,
              description: desc,
              ...(foreign || saved ? receiptRecord : {}),
            });
          }
          succeed(amount_each);
          return;
        }

        // Create. Idempotency check only applies to a single transaction.
        if (!isCombine) {
          const existing = await getSplitDecision(members[0].id);
          if (existing) {
            await markSplit(members[0].id);
            onSuccess(existing.amount_each);
            return;
          }
        }

        // Local-first: commit the split, then push. The previous order
        // (remote, then local, rolling the remote back on local failure) lost
        // the user's work whenever Splitwise was unreachable.
        const ts = Date.now();
        const createdAt = new Date().toISOString();
        const params = {
          amount: effectiveTotal, description: desc, currency: expenseCurrency,
          currentUserId: user_id!, friendIds, groupId: effectiveGroupId, ...shares,
        };

        // amount_each must be the owner's actual owed share (not a naive
        // equal division), so it matches exactly what the real Splitwise
        // expense will show once the queued push succeeds. buildExpenseBody
        // is the same owner-owed-share math createExpense/updateExpense use.
        const { ownerOwedCents } = buildExpenseBody(params);
        const ownerOwedShare = (foreign ? ownerChargedCents : ownerOwedCents) / 100;
        const decisions: SplitDecision[] = members.map((t) => ({
          id: `${t.id}-${ts}`,
          transaction_id: t.id,
          splitwise_expense_id: null,   // backfilled when the push succeeds
          friend_ids: friendIds,
          friend_names: friendNames,
          amount_each: ownerOwedShare,
          created_at: createdAt,
          description: desc,
          ...(foreign ? receiptRecord : {}),
        }));

        await commitCombinedSplit(decisions);
        await enqueueOp({
          id: generateId('op'),
          op_type: 'create',
          transaction_id: members[0].id,
          expense_id: null,
          // combinedTransactionIds lets flushQueue backfill every member's
          // decision row on success, not just the anchor transaction_id.
          payload: JSON.stringify({ ...params, combinedTransactionIds: members.map((t) => t.id) }),
          attempts: 0,
          last_error: null,
          created_at: createdAt,
        });

        // Fire and forget: the split is already safe locally, so a slow or
        // failing push must not block dismissing the sheet.
        void flushQueue();
        succeed(ownerOwedShare);
      } catch (err) {
        if (err instanceof SplitwiseAuthError) {
          useAuthStore.getState().reportAuthFailure();
          toast.show('Splitwise session expired. Please sign in again.', 'error');
        } else {
          toast.show('Failed to add expense. Please try again.', 'error');
        }
      } finally {
        setSubmitting(false);
      }
    }

    // Keep the pinned footer's press handler pointing at this render's
    // closure (see submitRef above).
    submitRef.current = handleAddToSplitwise;

    const titleColor = merchantColor(title || '?');
    const titleInitial = (title || '?')[0].toUpperCase();

    // Header content differs by mode but must be a single element (not an
    // inline component) — see the ListHeaderComponent prop below.
    const listHeader = (
      <View>
        {/* Title + total */}
        <View style={styles.txSummary}>
          <View style={[styles.txAvatar, { backgroundColor: titleColor + '18' }]}>
            <Text style={[styles.txAvatarText, { color: titleColor }]}>{titleInitial}</Text>
          </View>
          <View style={styles.txInfo}>
            <BottomSheetTextInput
              style={styles.titleInput}
              value={title}
              onChangeText={setTitle}
              placeholder="Split title"
              placeholderTextColor={Colors.textTertiary}
              accessibilityLabel="Split title"
              returnKeyType="done"
            />
            <Text style={styles.txTotal}>
              {foreign ? formatMoney(foreign.totalCents, foreign.currency) : formatMoney(chargedCents, currency)}
            </Text>
            {foreign && (
              <Text style={styles.txCharged}>{formatMoney(chargedCents, currency)} charged to your card</Text>
            )}
          </View>
        </View>

        {/* A converted total is at the market rate by construction, and the
            field says so; there is nothing to compare or confirm. */}
        {foreign && convertedTotalCents === 0 && (
          <FxSummary
            impliedRate={impliedRate(chargedCents, foreign.totalCents)}
            reference={reference}
            match={match}
            confirmLabel={hasItems ? 'This receipt belongs to this charge' : 'This rupee amount is right'}
            confirmed={confirmedPair === pair}
            onChangeConfirmed={(yes) => setConfirmedPair(yes ? pair : null)}
          />
        )}

        {/* Equal / Custom / Receipt segmented control */}
        {selected.size > 0 && (
          <View style={styles.segmented}>
            <Pressable
              style={[styles.segBtn, splitMode === 'equal' && styles.segBtnActive]}
              onPress={() => setSplitMode('equal')}
              accessibilityRole="button"
              accessibilityState={{ selected: splitMode === 'equal' }}
            >
              <Text style={[styles.segText, splitMode === 'equal' && styles.segTextActive]}>
                Equal
              </Text>
            </Pressable>
            <Pressable
              style={[styles.segBtn, splitMode === 'custom' && styles.segBtnActive]}
              onPress={switchToCustom}
              accessibilityRole="button"
              accessibilityState={{ selected: splitMode === 'custom' }}
            >
              <Text style={[styles.segText, splitMode === 'custom' && styles.segTextActive]}>
                Custom
              </Text>
            </Pressable>
            <Pressable
              style={[styles.segBtn, splitMode === 'shares' && styles.segBtnActive]}
              onPress={switchToShares}
              accessibilityRole="button"
              accessibilityState={{ selected: splitMode === 'shares' }}
            >
              <Text style={[styles.segText, splitMode === 'shares' && styles.segTextActive]}>
                Shares
              </Text>
            </Pressable>
            {/* Unavailable for combined-transaction splits — a receipt is one physical purchase. */}
            {!isCombine && (
              <Pressable
                style={[styles.segBtn, splitMode === 'receipt' && styles.segBtnActive]}
                onPress={switchToReceipt}
                accessibilityRole="button"
                accessibilityState={{ selected: splitMode === 'receipt' }}
              >
                <Text style={[styles.segText, splitMode === 'receipt' && styles.segTextActive]}>
                  Receipt
                </Text>
              </Pressable>
            )}
          </View>
        )}

        {/* Receipt mode has its own toggle; a combined split has no single charge. */}
        {selected.size > 0 && splitMode !== 'receipt' && !isCombine && currency === 'USD' && (
          <>
            <CurrencyToggle label="Split in" currency={receiptCurrency} onChange={changeCurrency} />
            {isForeign && !hasItems && (
              <RupeeTotalField
                totalCents={manualTotalCents}
                onChangeTotalCents={changeTypedTotal}
                note={
                  convertedTotalCents > 0
                    ? `Converted at ${formatRate(reference!.rate)} (${formatDayLabel(reference!.date)}). Edit if you know the exact amount.`
                    : lookup.status === 'loading'
                    ? 'Converting…'
                    : lookup.status === 'done' && !reference && totalMissing
                    ? 'No exchange rate available. Enter the rupee total.'
                    : null
                }
              />
            )}
          </>
        )}

        {splitMode === 'equal' ? (
          <>
            <View style={styles.tabRow}>
              <Pressable
                style={[styles.tabBtn, friendTab === 'friends' && styles.tabBtnActive]}
                onPress={() => setFriendTab('friends')}
                accessibilityRole="button"
                accessibilityState={{ selected: friendTab === 'friends' }}
              >
                <Text style={[styles.tabText, friendTab === 'friends' && styles.tabTextActive]}>Friends</Text>
              </Pressable>
              <Pressable
                style={[styles.tabBtn, friendTab === 'groups' && styles.tabBtnActive]}
                onPress={showGroupsTab}
                accessibilityRole="button"
                accessibilityState={{ selected: friendTab === 'groups' }}
              >
                <Text style={[styles.tabText, friendTab === 'groups' && styles.tabTextActive]}>Groups</Text>
              </Pressable>
            </View>

            {pickedGroup && (
              <View style={styles.groupChipRow}>
                <View style={styles.groupChip}>
                  <Ionicons name="people-outline" size={13} color={Colors.primary} />
                  <Text style={styles.groupChipText} numberOfLines={1}>{pickedGroup.name}</Text>
                  <Pressable
                    onPress={clearGroup}
                    hitSlop={10}
                    accessibilityRole="button"
                    accessibilityLabel={`Remove group ${pickedGroup.name}`}
                  >
                    <Ionicons name="close" size={14} color={Colors.primary} />
                  </Pressable>
                </View>
              </View>
            )}

            {/* Equal split preview */}
            {selected.size > 0 && !totalMissing && (
              <View style={styles.splitPreview}>
                <Ionicons
                  name="people-outline"
                  size={16}
                  color={Colors.primary}
                  style={{ marginRight: 6 }}
                />
                <Text style={styles.splitPreviewText}>
                  {formatMoney(ownerShareCents, splitCurrency)} each{chargedNote(ownerChargedCents)} · {n} people
                </Text>
              </View>
            )}

            {/* Search */}
            <View style={styles.searchRow}>
              <Ionicons
                name="search-outline"
                size={16}
                color={Colors.textTertiary}
                style={styles.searchIcon}
              />
              <BottomSheetTextInput
                style={styles.searchInput}
                placeholder="Search friends…"
                placeholderTextColor={Colors.textTertiary}
                value={query}
                onChangeText={setQuery}
                autoCorrect={false}
                clearButtonMode="while-editing"
                returnKeyType="search"
                accessibilityLabel="Search friends"
              />
            </View>

            <Text style={styles.sectionLabel}>
              {query !== '' && (friendTab === 'friends' ? filtered : filteredGroups).length === 0
                ? `No results for "${query}"`
                : friendTab === 'groups'
                ? 'Pick a group to split with'
                : 'Select friends to split with'}
            </Text>
          </>
        ) : splitMode === 'custom' ? (
          <>
            {/* Owner share card */}
            <View style={[styles.ownerCard, isOverBudget && styles.ownerCardError]}>
              <View>
                <Text style={[styles.ownerLabel, isOverBudget && styles.ownerLabelError]}>
                  Your share
                </Text>
                {isOverBudget && (
                  <Text style={styles.ownerHint}>Reduce friend amounts to balance</Text>
                )}
              </View>
              <Text style={[styles.ownerAmount, isOverBudget && styles.ownerAmountError]}>
                {isOverBudget ? '—' : `${formatMoney(ownerShareCents, splitCurrency)}${chargedNote(ownerChargedCents)}`}
              </Text>
            </View>

            <Text style={styles.sectionLabel}>Custom amounts</Text>
          </>
        ) : splitMode === 'shares' ? (
          <>
            <View style={styles.ownerCard}>
              <View style={styles.ownerCardInfo}>
                <Text style={styles.ownerLabel}>Your share</Text>
                <Text style={styles.ownerHint}>
                  {formatMoney(shareCents[ownerId] ?? 0, splitCurrency)}{chargedNote(ownerChargedCents)}
                </Text>
              </View>
              <View style={styles.stepper}>
                <Pressable
                  style={({ pressed }) => [styles.stepBtn, pressed && styles.stepBtnPressed]}
                  onPress={() => adjustShareCount(ownerId, -1)}
                  accessibilityLabel="Decrease your share count"
                >
                  <Ionicons name="remove" size={18} color={Colors.textPrimary} />
                </Pressable>
                <Text style={styles.shareCount} accessibilityLabel="Your share count">
                  {shareCounts[ownerId] ?? 1}
                </Text>
                <Pressable
                  style={({ pressed }) => [styles.stepBtn, pressed && styles.stepBtnPressed]}
                  onPress={() => adjustShareCount(ownerId, 1)}
                  accessibilityLabel="Increase your share count"
                >
                  <Ionicons name="add" size={18} color={Colors.textPrimary} />
                </Pressable>
              </View>
            </View>

            <Text style={styles.sectionLabel}>Shares</Text>
          </>
        ) : (
          <>
            {receiptStage === 'capture' ? (
              <ReceiptCapture
                scanning={scanning}
                onTakePhoto={() => runReceiptScan('camera')}
                onChoosePhoto={() => runReceiptScan('library')}
                onSkip={() => setReceiptStage('assign')}
              />
            ) : (
              <>
                <ReceiptSummary
                  itemsTotalCents={receipt.enteredItemsTotalCents}
                  taxCents={taxCents}
                  tipCents={tipCents}
                  onChangeTaxCents={setTaxCents}
                  onChangeTipCents={setTipCents}
                  chargedCents={chargedCents}
                  useReceiptTotal={useReceiptTotal}
                  onChangeUseReceiptTotal={setUseReceiptTotal}
                  onRetakePhoto={handleRetakePhoto}
                  hasUnassignedItems={receipt.unassignedItemIds.length > 0}
                  currency={splitCurrency}
                  roundOffCents={roundOffCents}
                  printedTotalCents={printedTotalCents}
                  isForeign={isForeign}
                  onChangeCurrency={currency === 'USD' ? changeCurrency : undefined}
                />
                <Pressable
                  style={({ pressed }) => [styles.addItemBtn, pressed && styles.addItemBtnPressed]}
                  onPress={addReceiptItem}
                  accessibilityRole="button"
                  accessibilityLabel="Add item"
                >
                  <Ionicons name="add-circle-outline" size={18} color={Colors.primary} style={{ marginRight: 6 }} />
                  <Text style={styles.addItemText}>Add item</Text>
                </Pressable>
                <Text style={styles.sectionLabel}>Items</Text>
              </>
            )}
          </>
        )}
      </View>
    );

    // isLoading/empty replace the list body only in equal mode (custom mode's
    // data is the already-selected friends, which is never empty in practice).
    const listEmpty =
      splitMode === 'equal' ? (
        isLoading ? (
          <ActivityIndicator color={Colors.primary} style={styles.spinner} />
        ) : friendTab === 'groups' && groups.length === 0 ? (
          <View style={styles.emptyContainer}>
            <Ionicons name="people-outline" size={32} color={Colors.textTertiary} />
            <Text style={styles.emptyText}>No Splitwise groups found.</Text>
          </View>
        ) : friendTab === 'friends' && friends.length === 0 ? (
          <View style={styles.emptyContainer}>
            <Ionicons name="people-outline" size={32} color={Colors.textTertiary} />
            <Text style={styles.emptyText}>No Splitwise friends found.</Text>
          </View>
        ) : null
      ) : splitMode === 'receipt' ? (
        scanning ? (
          <ActivityIndicator color={Colors.primary} style={styles.spinner} />
        ) : receiptStage === 'assign' ? (
          <View style={styles.emptyContainer}>
            <Ionicons name="receipt-outline" size={32} color={Colors.textTertiary} />
            <Text style={styles.emptyText}>No items yet. Tap “Add item” to enter one manually.</Text>
          </View>
        ) : null
      ) : null;

    const data: (SplitwiseFriend | SplitwiseGroup | ReceiptItem)[] =
      splitMode === 'equal'
        ? friendTab === 'groups' ? filteredGroups : filtered
        : splitMode === 'custom' || splitMode === 'shares' ? selectedFriends
        : items;

    // Per-person breakdown strip pinned to the bottom of the list content
    // (the FlatList's own footer prop — unrelated to, and safe alongside,
    // the sheet's pinned `footerComponent` CTA).
    const receiptListFooter =
      splitMode === 'receipt' && receiptStage === 'assign' ? (
        <View style={styles.receiptFooterStrip}>
          {receiptParticipants.map((p) => (
            <View key={p.id} style={styles.receiptFooterRow}>
              <Text style={styles.receiptFooterName} numberOfLines={1}>
                {p.label}
              </Text>
              <Text style={styles.receiptFooterAmount}>
                {formatMoney(receipt.totalPerParticipantCents[p.id] ?? 0, splitCurrency)}
              </Text>
              {foreign && (
                <Text style={styles.receiptFooterCharged}>
                  {formatMoney(
                    // Until every item is assigned the owner has no remainder
                    // to absorb yet, only a share like anyone else's.
                    p.id === ownerId && receipt.unassignedItemIds.length === 0
                      ? ownerChargedCents
                      : toChargedCents(receipt.totalPerParticipantCents[p.id] ?? 0, foreign.totalCents, chargedCents),
                    currency
                  )}
                </Text>
              )}
            </View>
          ))}
        </View>
      ) : null;

    return (
      <BottomSheetModal
        ref={ref}
        snapPoints={['55%', '90%']}
        enableDynamicSizing={false}
        enablePanDownToClose
        handleIndicatorStyle={styles.indicator}
        backgroundStyle={styles.sheetBg}
        keyboardBehavior="interactive"
        keyboardBlurBehavior="restore"
        footerComponent={renderFooter}
      >
        <BottomSheetFlatList
          testID="picker-list"
          data={data}
          keyExtractor={(x: { id: string }) => x.id}
          style={styles.list}
          contentContainerStyle={[styles.listContent, { paddingBottom: contentPaddingBottom }]}
          keyboardShouldPersistTaps="handled"
          ListHeaderComponent={listHeader}
          ListEmptyComponent={listEmpty}
          ListFooterComponent={receiptListFooter}
          renderItem={({ item }) => {
            if (splitMode === 'equal') {
              if (friendTab === 'groups') {
                const group = item as SplitwiseGroup;
                return <GroupRow group={group} isSelected={pickedGroup?.id === group.id} onPick={pickGroup} />;
              }
              const friend = item as SplitwiseFriend;
              return <EqualRow friend={friend} isSelected={selected.has(friend.id)} onToggle={toggle} />;
            }
            if (splitMode === 'custom') {
              const friend = item as SplitwiseFriend;
              return (
                <CustomRow
                  friend={friend}
                  amount={customAmounts[friend.id] ?? 0}
                  currency={splitCurrency}
                  note={foreign ? formatMoney(friendChargedCents(friend.id), currency) : undefined}
                  onDecrease={() => adjustAmount(friend.id, -amountStep)}
                  onIncrease={() => adjustAmount(friend.id, amountStep)}
                  onCommit={(v) => commitAmount(friend.id, v)}
                />
              );
            }
            if (splitMode === 'shares') {
              const friend = item as SplitwiseFriend;
              return (
                <ShareRow
                  friend={friend}
                  count={shareCounts[friend.id] ?? 1}
                  amountLabel={`${formatMoney(shareCents[friend.id] ?? 0, splitCurrency)}${chargedNote(friendChargedCents(friend.id))}`}
                  onDecrease={() => adjustShareCount(friend.id, -1)}
                  onIncrease={() => adjustShareCount(friend.id, 1)}
                  onCommit={(v) => commitShareCount(friend.id, v)}
                />
              );
            }
            const receiptItem = item as ReceiptItem;
            return (
              <ReceiptItemRow
                item={receiptItem}
                participants={receiptParticipants}
                currency={splitCurrency}
                onChangeName={updateReceiptItemName}
                onChangePriceCents={updateReceiptItemPriceCents}
                onDelete={deleteReceiptItem}
                onChangeAssignees={updateReceiptItemAssignees}
                onToggleByCount={toggleReceiptItemByCount}
                onChangeUnits={updateReceiptItemUnits}
                onChangeQuantity={updateReceiptItemQuantity}
              />
            );
          }}
        />
      </BottomSheetModal>
    );
  }
);

const EqualRow = memo(function EqualRow({
  friend,
  isSelected,
  onToggle,
}: {
  friend: SplitwiseFriend;
  isSelected: boolean;
  onToggle: (id: string) => void;
}) {
  const initial = friend.display_name[0].toUpperCase();
  const avatarColor = merchantColor(friend.display_name);

  return (
    <Pressable
      style={({ pressed }) => [
        styles.friendRow,
        isSelected && styles.friendRowSelected,
        pressed && !isSelected && styles.friendRowPressed,
      ]}
      onPress={() => onToggle(friend.id)}
      accessibilityRole="checkbox"
      accessibilityState={{ checked: isSelected }}
      accessibilityLabel={friend.display_name}
    >
      <View style={[styles.avatar, { backgroundColor: avatarColor + '18' }]}>
        <Text style={[styles.avatarText, { color: avatarColor }]}>{initial}</Text>
      </View>
      <Text style={[styles.friendName, isSelected && styles.friendNameSelected]} numberOfLines={1}>
        {friend.display_name}
      </Text>
      <View style={[styles.checkbox, isSelected && styles.checkboxSelected]}>
        {isSelected && <Ionicons name="checkmark" size={13} color={Colors.textInverse} />}
      </View>
    </Pressable>
  );
});

const GroupRow = memo(function GroupRow({
  group,
  isSelected,
  onPick,
}: {
  group: SplitwiseGroup;
  isSelected: boolean;
  onPick: (group: SplitwiseGroup) => void;
}) {
  const avatarColor = merchantColor(group.name);
  return (
    <Pressable
      style={({ pressed }) => [
        styles.friendRow,
        isSelected && styles.friendRowSelected,
        pressed && !isSelected && styles.friendRowPressed,
      ]}
      onPress={() => onPick(group)}
      accessibilityRole="button"
      accessibilityLabel={group.name}
    >
      <View style={[styles.avatar, { backgroundColor: avatarColor + '18' }]}>
        <Ionicons name="people" size={18} color={avatarColor} />
      </View>
      {/* minWidth: 0 lets a long group name truncate instead of pushing the
          member count off the row on web. */}
      <View style={styles.groupRowInfo}>
        <Text style={[styles.friendName, isSelected && styles.friendNameSelected]} numberOfLines={1}>
          {group.name}
        </Text>
        <Text style={styles.groupRowMembers} numberOfLines={1}>
          {group.member_ids.length} {group.member_ids.length === 1 ? 'person' : 'people'}
        </Text>
      </View>
      <Ionicons name="chevron-forward" size={16} color={Colors.textTertiary} />
    </Pressable>
  );
});

function CustomRow({
  friend,
  amount,
  currency,
  note,
  onDecrease,
  onIncrease,
  onCommit,
}: {
  friend: SplitwiseFriend;
  amount: number;
  currency: string;
  /** Secondary line under the name, e.g. the amount in the charge's currency. */
  note?: string;
  onDecrease: () => void;
  onIncrease: () => void;
  onCommit: (value: number) => void;
}) {
  const [focused, setFocused] = useState(false);
  const [text, setText] = useState(amount.toFixed(2));

  useEffect(() => {
    if (!focused) setText(amount.toFixed(2));
  }, [amount, focused]);

  function handleBlur() {
    setFocused(false);
    const parsed = parseAmount(text);
    if (!isNaN(parsed) && parsed >= 0) {
      const rounded = Math.round(parsed * 100) / 100;
      onCommit(rounded);
      setText(rounded.toFixed(2));
    } else {
      setText(amount.toFixed(2));
    }
  }

  const initial = friend.display_name[0].toUpperCase();
  const avatarColor = merchantColor(friend.display_name);

  return (
    <View style={styles.customRow}>
      <View style={[styles.avatar, { backgroundColor: avatarColor + '18' }]}>
        <Text style={[styles.avatarText, { color: avatarColor }]}>{initial}</Text>
      </View>
      <Text style={styles.customName} numberOfLines={1}>
        {friend.display_name}
      </Text>
      <View style={styles.stepper}>
        <Pressable
          style={({ pressed }) => [styles.stepBtn, pressed && styles.stepBtnPressed]}
          onPress={onDecrease}
          accessibilityLabel={`Decrease ${friend.display_name}'s share`}
        >
          <Ionicons name="remove" size={18} color={Colors.textPrimary} />
        </Pressable>
        <View style={styles.stepAmountWrap}>
          <Text style={styles.stepDollar}>{currencySymbol(currency)}</Text>
          <BottomSheetTextInput
            style={styles.stepInput}
            value={text}
            onChangeText={setText}
            onFocus={() => setFocused(true)}
            onBlur={handleBlur}
            keyboardType="decimal-pad"
            selectTextOnFocus
            accessibilityLabel={`${friend.display_name}'s share amount`}
          />
        </View>
        <Pressable
          style={({ pressed }) => [styles.stepBtn, pressed && styles.stepBtnPressed]}
          onPress={onIncrease}
          accessibilityLabel={`Increase ${friend.display_name}'s share`}
        >
          <Ionicons name="add" size={18} color={Colors.textPrimary} />
        </Pressable>
      </View>
    </View>
  );
}

function ShareRow({
  friend, count, amountLabel, onDecrease, onIncrease, onCommit,
}: {
  friend: SplitwiseFriend;
  count: number;
  amountLabel: string;
  onDecrease: () => void;
  onIncrease: () => void;
  onCommit: (value: number) => void;
}) {
  const [focused, setFocused] = useState(false);
  const [text, setText] = useState(String(count));

  useEffect(() => {
    if (!focused) setText(String(count));
  }, [count, focused]);

  function handleBlur() {
    setFocused(false);
    const parsed = parseInt(text, 10);
    if (!isNaN(parsed) && parsed >= 0) {
      onCommit(parsed);
      setText(String(parsed));
    } else {
      setText(String(count));
    }
  }

  const initial = friend.display_name[0].toUpperCase();
  const avatarColor = merchantColor(friend.display_name);

  return (
    <View style={styles.customRow}>
      <View style={[styles.avatar, { backgroundColor: avatarColor + '18' }]}>
        <Text style={[styles.avatarText, { color: avatarColor }]}>{initial}</Text>
      </View>
      {/* minWidth: 0 lets a long name truncate instead of pushing the stepper
          off the row on web, where a flex item's default min-width is its
          content size, not 0. */}
      <View style={styles.shareInfo}>
        <Text style={styles.customName} numberOfLines={1}>{friend.display_name}</Text>
        <Text style={styles.shareAmount}>
          {count} {count === 1 ? 'share' : 'shares'} · {amountLabel}
        </Text>
      </View>
      <View style={styles.stepper}>
        <Pressable
          style={({ pressed }) => [styles.stepBtn, pressed && styles.stepBtnPressed]}
          onPress={onDecrease}
          accessibilityLabel={`Decrease ${friend.display_name}'s share count`}
        >
          <Ionicons name="remove" size={18} color={Colors.textPrimary} />
        </Pressable>
        <BottomSheetTextInput
          style={styles.shareInput}
          value={text}
          onChangeText={setText}
          onFocus={() => setFocused(true)}
          onBlur={handleBlur}
          keyboardType="number-pad"
          selectTextOnFocus
          accessibilityLabel={`${friend.display_name}'s share count`}
        />
        <Pressable
          style={({ pressed }) => [styles.stepBtn, pressed && styles.stepBtnPressed]}
          onPress={onIncrease}
          accessibilityLabel={`Increase ${friend.display_name}'s share count`}
        >
          <Ionicons name="add" size={18} color={Colors.textPrimary} />
        </Pressable>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  indicator: { backgroundColor: Colors.border, width: 36 },
  sheetBg: { backgroundColor: Colors.surface },
  // paddingBottom is dynamic — see contentPaddingBottom above the FlatList,
  // which reserves room for the pinned footer's measured height.
  listContent: { paddingHorizontal: Spacing.xl, paddingTop: Spacing.sm },
  footer: { backgroundColor: Colors.surface },

  txSummary: {
    flexDirection: 'row',
    alignItems: 'center',
    marginBottom: Spacing.md,
  },
  txAvatar: {
    width: 48,
    height: 48,
    borderRadius: Radius.md,
    justifyContent: 'center',
    alignItems: 'center',
    marginRight: Spacing.md,
  },
  txAvatarText: { fontSize: 20, fontWeight: '700' },
  txInfo: { flex: 1 },
  titleInput: {
    fontSize: 17,
    fontWeight: '700',
    color: Colors.textPrimary,
    paddingVertical: 2,
  },
  txTotal: {
    fontSize: 24,
    fontWeight: '800',
    color: Colors.textPrimary,
    letterSpacing: -0.5,
  },
  txCharged: { fontSize: 13, color: Colors.textSecondary, marginTop: 2 },

  segmented: {
    flexDirection: 'row',
    backgroundColor: Colors.surfaceMuted,
    borderRadius: Radius.md,
    padding: 3,
    marginBottom: Spacing.md,
  },
  segBtn: {
    flex: 1,
    paddingVertical: 8,
    borderRadius: Radius.sm,
    alignItems: 'center',
  },
  segBtnActive: { backgroundColor: Colors.surface, ...Shadow.sm },
  segText: { fontSize: 13, fontWeight: '600', color: Colors.textSecondary },
  segTextActive: { color: Colors.textPrimary },

  tabRow: {
    flexDirection: 'row',
    backgroundColor: Colors.surfaceMuted,
    borderRadius: Radius.md,
    padding: 3,
    marginBottom: Spacing.sm,
  },
  tabBtn: { flex: 1, paddingVertical: 7, borderRadius: Radius.sm, alignItems: 'center' },
  tabBtnActive: { backgroundColor: Colors.surface, ...Shadow.sm },
  tabText: { fontSize: 13, fontWeight: '600', color: Colors.textSecondary },
  tabTextActive: { color: Colors.textPrimary },
  groupChipRow: { flexDirection: 'row', marginBottom: Spacing.sm },
  groupChip: {
    flexDirection: 'row', alignItems: 'center', gap: 5,
    backgroundColor: Colors.primaryMuted, borderRadius: Radius.full,
    paddingHorizontal: 10, paddingVertical: 5, flexShrink: 1, maxWidth: '100%',
  },
  groupChipText: { fontSize: 12, fontWeight: '600', color: Colors.primary, flexShrink: 1, minWidth: 0 },
  groupRowInfo: { flex: 1, minWidth: 0, marginRight: Spacing.sm },
  groupRowMembers: { fontSize: 12, color: Colors.textTertiary, marginTop: 1 },

  splitPreview: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: Colors.primaryMuted,
    borderRadius: Radius.md,
    paddingVertical: Spacing.sm,
    paddingHorizontal: Spacing.md,
    marginBottom: Spacing.md,
  },
  splitPreviewText: { fontSize: 14, color: Colors.primary, fontWeight: '600' },

  ownerCard: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    backgroundColor: Colors.primaryMuted,
    borderRadius: Radius.md,
    paddingVertical: Spacing.md,
    paddingHorizontal: Spacing.lg,
    marginBottom: Spacing.md,
  },
  ownerCardError: { backgroundColor: Colors.errorLight },
  ownerCardInfo: { flex: 1, minWidth: 0 },
  ownerLabel: { fontSize: 14, fontWeight: '600', color: Colors.primary },
  ownerLabelError: { color: Colors.error },
  ownerHint: { fontSize: 11, color: Colors.error, marginTop: 2 },
  ownerAmount: {
    fontSize: 22,
    fontWeight: '800',
    color: Colors.primary,
    fontVariant: ['tabular-nums'],
  },
  ownerAmountError: { color: Colors.error },
  shareCount: {
    minWidth: 34, textAlign: 'center',
    fontSize: 15, fontWeight: '700', color: Colors.textPrimary,
  },

  searchRow: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: Colors.surfaceMuted,
    borderRadius: Radius.md,
    paddingHorizontal: Spacing.md,
    marginBottom: Spacing.md,
    height: 40,
  },
  searchIcon: { marginRight: Spacing.sm },
  searchInput: { flex: 1, fontSize: 15, color: Colors.textPrimary, height: 40 },

  sectionLabel: {
    fontSize: 12,
    fontWeight: '600',
    color: Colors.textSecondary,
    textTransform: 'uppercase',
    letterSpacing: 0.8,
    marginBottom: Spacing.sm,
  },

  spinner: { marginTop: 40 },
  emptyContainer: { alignItems: 'center', paddingTop: 40, gap: Spacing.md },
  emptyText: { fontSize: 14, color: Colors.textSecondary },

  list: { flex: 1 },

  friendRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: Spacing.md,
    paddingHorizontal: Spacing.md,
    borderRadius: Radius.md,
    marginBottom: Spacing.xs,
    backgroundColor: Colors.surfaceMuted,
  },
  friendRowSelected: { backgroundColor: Colors.primaryMuted },
  friendRowPressed: { backgroundColor: Colors.border },

  avatar: {
    width: 36,
    height: 36,
    borderRadius: Radius.sm,
    justifyContent: 'center',
    alignItems: 'center',
    marginRight: Spacing.md,
  },
  avatarText: { fontSize: 14, fontWeight: '700' },

  friendName: { flex: 1, fontSize: 15, color: Colors.textPrimary, fontWeight: '500' },
  friendNameSelected: { fontWeight: '600', color: Colors.primary },

  checkbox: {
    width: 22,
    height: 22,
    borderRadius: Radius.sm,
    borderWidth: 1.5,
    borderColor: Colors.border,
    justifyContent: 'center',
    alignItems: 'center',
    backgroundColor: Colors.surface,
  },
  checkboxSelected: { backgroundColor: Colors.primary, borderColor: Colors.primary },

  customRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: Spacing.sm,
    paddingHorizontal: Spacing.md,
    borderRadius: Radius.md,
    marginBottom: Spacing.xs,
    backgroundColor: Colors.surfaceMuted,
    minHeight: 60,
  },
  customName: {
    flex: 1,
    fontSize: 15,
    fontWeight: '500',
    color: Colors.textPrimary,
    marginRight: Spacing.sm,
  },
  stepper: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: Colors.surface,
    borderRadius: Radius.sm,
    borderWidth: 1,
    borderColor: Colors.border,
    overflow: 'hidden',
  },
  stepBtn: {
    width: 36,
    height: 44,
    justifyContent: 'center',
    alignItems: 'center',
  },
  stepBtnPressed: { backgroundColor: Colors.surfaceMuted },
  stepAmountWrap: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: Spacing.xs,
    minWidth: 72,
    justifyContent: 'center',
  },
  stepDollar: { fontSize: 13, color: Colors.textSecondary, fontWeight: '500' },
  shareInfo: { flex: 1, minWidth: 0, marginRight: Spacing.sm },
  shareAmount: { fontSize: 12, color: Colors.textSecondary, marginTop: 2 },
  shareInput: {
    minWidth: 34, textAlign: 'center',
    fontSize: 15, fontWeight: '700', color: Colors.textPrimary,
  },
  stepInput: {
    fontSize: 15,
    fontWeight: '700',
    color: Colors.textPrimary,
    fontVariant: ['tabular-nums'],
    minWidth: 52,
    textAlign: 'center',
    height: 44,
    paddingHorizontal: 2,
  },

  addBtn: {
    backgroundColor: Colors.primary,
    borderRadius: Radius.lg,
    paddingVertical: 16,
    flexDirection: 'row',
    justifyContent: 'center',
    alignItems: 'center',
    marginHorizontal: Spacing.xl,
    marginTop: Spacing.md,
    marginBottom: Spacing.md,
    minHeight: 52,
    ...Shadow.sm,
  },
  addBtnDisabled: { backgroundColor: Colors.surfaceMuted },
  addBtnPressed: { backgroundColor: Colors.primaryDark },
  addBtnText: { color: Colors.textInverse, fontSize: 16, fontWeight: '700' },
  addBtnTextDisabled: { color: Colors.textTertiary },

  addItemBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: Colors.primaryMuted,
    borderRadius: Radius.md,
    paddingVertical: Spacing.sm,
    marginBottom: Spacing.md,
  },
  addItemBtnPressed: { backgroundColor: Colors.primaryLight },
  addItemText: { fontSize: 14, fontWeight: '600', color: Colors.primary },

  receiptFooterStrip: {
    marginTop: Spacing.sm,
    paddingTop: Spacing.md,
    borderTopWidth: 1,
    borderTopColor: Colors.border,
  },
  receiptFooterRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingVertical: 4,
  },
  receiptFooterName: { flex: 1, fontSize: 13, color: Colors.textSecondary, marginRight: Spacing.sm },
  receiptFooterCharged: {
    fontSize: 12,
    color: Colors.textSecondary,
    fontVariant: ['tabular-nums'],
    minWidth: 64,
    textAlign: 'right',
    marginLeft: Spacing.sm,
  },
  receiptFooterAmount: {
    fontSize: 13,
    fontWeight: '700',
    color: Colors.textPrimary,
    fontVariant: ['tabular-nums'],
  },
});
