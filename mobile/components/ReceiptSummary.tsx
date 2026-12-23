// mobile/components/ReceiptSummary.tsx
//
// Assign-stage summary for the Receipt split mode: itemized subtotal,
// editable tax/tip fields (Gemini extraction is unreliable, so these must be
// user-correctable), a receipt-total-vs-charged-amount reconciliation, and a
// "Retake photo" link. Purely presentational (see Task 5 brief) —
// FriendPickerSheet (Task 6) owns `taxCents`/`tipCents`/`useReceiptTotal`
// state and passes it in as props. Tax/tip fields follow the same
// local-state + commit-on-blur pattern as `CustomRow` in FriendPickerSheet.tsx.
import { useEffect, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { BottomSheetTextInput } from '@gorhom/bottom-sheet';
import { Ionicons } from '@expo/vector-icons';
import { currencySymbol, formatMoney, parseAmount } from '@/lib/money';
import { Colors, Radius, Spacing } from '@/lib/theme';

interface Props {
  itemsTotalCents: number;
  taxCents: number;
  tipCents: number;
  onChangeTaxCents: (cents: number) => void;
  onChangeTipCents: (cents: number) => void;
  // The bank-charged amount (`totalAmount` in FriendPickerSheet) — what gets
  // sent to Splitwise unless `useReceiptTotal` overrides it.
  chargedCents: number;
  useReceiptTotal: boolean;
  onChangeUseReceiptTotal: (value: boolean) => void;
  onRetakePhoto: () => void;
  // While true, the reconciliation card is suppressed — with items still
  // unassigned, `itemsTotalCents`/`receiptTotalCents` (assigned-only) don't
  // yet reflect the full receipt, so any delta shown would be bogus.
  hasUnassignedItems: boolean;
  currency: string;
  roundOffCents: number;
  /** The total printed on the receipt, if it was read. */
  printedTotalCents: number | null;
  /**
   * The receipt is in another currency than the charge, so the two totals
   * cannot be compared and the receipt's is always the one that is split.
   */
  isForeign: boolean;
  /** Offered only where a rupee receipt is possible. */
  onChangeCurrency?: (currency: string) => void;
}

function MoneyField({
  label,
  cents,
  currency,
  onCommitCents,
}: {
  label: string;
  currency: string;
  cents: number;
  onCommitCents: (cents: number) => void;
}) {
  const [focused, setFocused] = useState(false);
  const [text, setText] = useState((cents / 100).toFixed(2));

  useEffect(() => {
    if (!focused) setText((cents / 100).toFixed(2));
  }, [cents, focused]);

  function handleBlur() {
    setFocused(false);
    const parsed = parseAmount(text);
    if (!isNaN(parsed) && parsed >= 0) {
      const rounded = Math.round(parsed * 100) / 100;
      onCommitCents(Math.round(rounded * 100));
      setText(rounded.toFixed(2));
    } else {
      // Invalid — revert to the last-committed value, same as CustomRow.
      setText((cents / 100).toFixed(2));
    }
  }

  return (
    <View style={styles.fieldGroup}>
      <Text style={styles.fieldLabel}>{label}</Text>
      <View style={styles.fieldInputWrap}>
        <Text style={styles.fieldDollar}>{currencySymbol(currency)}</Text>
        <BottomSheetTextInput
          style={styles.fieldInput}
          value={text}
          onChangeText={setText}
          onFocus={() => setFocused(true)}
          onBlur={handleBlur}
          keyboardType="decimal-pad"
          selectTextOnFocus
          accessibilityLabel={label}
        />
      </View>
    </View>
  );
}

export function ReceiptSummary({
  itemsTotalCents,
  taxCents,
  tipCents,
  onChangeTaxCents,
  onChangeTipCents,
  chargedCents,
  useReceiptTotal,
  onChangeUseReceiptTotal,
  onRetakePhoto,
  hasUnassignedItems,
  currency,
  roundOffCents,
  printedTotalCents,
  isForeign,
  onChangeCurrency,
}: Props) {
  const receiptTotalCents = itemsTotalCents + taxCents + tipCents + roundOffCents;
  const deltaCents = receiptTotalCents - chargedCents; // > 0: receipt exceeds the charge
  // Suppressed while items remain unassigned — the delta isn't meaningful
  // until assignment is complete (see the `hasUnassignedItems` prop doc).
  // 1-cent tolerance matches FriendPickerSheet's `isOverBudget` (`< -1`)
  // convention from Equal/Custom mode, so the card's red styling and the
  // CTA's disabled state agree at the boundary.
  const showReconciliation = !isForeign && deltaCents !== 0 && !hasUnassignedItems;
  // Only the "receipt exceeds charge, still charging the bank amount" case
  // pushes the owner's share into the red (decision (A) in the plan) — a
  // receipt total below the charge is the existing, unchanged, non-error
  // "owner absorbs the difference" behavior.
  const overBudget = deltaCents > 1 && !useReceiptTotal;

  return (
    <View style={styles.container}>
      {onChangeCurrency && (
        <View style={styles.currencyRow}>
          <Text style={styles.fieldLabel}>Receipt in</Text>
          {['USD', 'INR'].map((c) => (
            <Pressable
              key={c}
              style={[styles.currencyChip, currency === c && styles.currencyChipActive]}
              onPress={() => onChangeCurrency(c)}
              hitSlop={6}
              accessibilityRole="button"
              accessibilityState={{ selected: currency === c }}
              accessibilityLabel={`Receipt is in ${c}`}
            >
              <Text style={[styles.currencyText, currency === c && styles.currencyTextActive]}>
                {currencySymbol(c)} {c}
              </Text>
            </Pressable>
          ))}
        </View>
      )}
      <View style={styles.itemsRow}>
        <Text style={styles.itemsLabel}>Items {formatMoney(itemsTotalCents, currency)}</Text>
        <Text style={styles.dot}>·</Text>
        <MoneyField label="Tax" currency={currency} cents={taxCents} onCommitCents={onChangeTaxCents} />
        <Text style={styles.dot}>·</Text>
        <MoneyField label={isForeign ? 'Service' : 'Tip'} currency={currency} cents={tipCents} onCommitCents={onChangeTipCents} />
      </View>

      <Text style={styles.totalsText}>
        {roundOffCents !== 0 ? `Round off ${formatMoney(roundOffCents, currency)} · ` : ''}
        Receipt total {formatMoney(receiptTotalCents, currency)}
        {isForeign ? '' : ` · Charged ${formatMoney(chargedCents, currency)}`}
      </Text>
      {isForeign && printedTotalCents !== null && printedTotalCents !== receiptTotalCents && (
        <Text style={styles.mismatchText}>
          The receipt itself says {formatMoney(printedTotalCents, currency)}. Check the items, tax and
          service charge.
        </Text>
      )}

      {showReconciliation && (
        <Pressable
          style={[styles.ownerCard, overBudget && styles.ownerCardError]}
          onPress={() => onChangeUseReceiptTotal(!useReceiptTotal)}
          accessibilityRole="switch"
          accessibilityState={{ checked: useReceiptTotal }}
          accessibilityLabel="Charge the receipt total instead of the bank amount"
        >
          <View style={styles.ownerCardText}>
            <Text style={[styles.ownerLabel, overBudget && styles.ownerLabelError]}>
              {deltaCents > 0
                ? `Receipt is $${(deltaCents / 100).toFixed(2)} more than the charge`
                : `Receipt is $${(-deltaCents / 100).toFixed(2)} less than the charge`}
            </Text>
            <Text style={styles.ownerHint}>
              {useReceiptTotal ? 'Charging the receipt total' : 'Tap to charge the receipt total instead'}
            </Text>
          </View>
          <View style={[styles.checkbox, useReceiptTotal && styles.checkboxSelected]}>
            {useReceiptTotal && <Ionicons name="checkmark" size={13} color={Colors.textInverse} />}
          </View>
        </Pressable>
      )}

      <Pressable onPress={onRetakePhoto} accessibilityRole="button" accessibilityLabel="Retake photo">
        <Text style={styles.retakeText}>Retake photo</Text>
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { marginBottom: Spacing.md },

  currencyRow: { flexDirection: 'row', alignItems: 'center', marginBottom: Spacing.sm },
  currencyChip: {
    borderRadius: Radius.full,
    borderWidth: 1,
    borderColor: Colors.border,
    paddingVertical: 5,
    paddingHorizontal: Spacing.md,
    marginLeft: Spacing.xs,
  },
  currencyChipActive: { backgroundColor: Colors.primary, borderColor: Colors.primary },
  currencyText: { fontSize: 12, fontWeight: '600', color: Colors.textSecondary },
  currencyTextActive: { color: Colors.textInverse },
  mismatchText: { fontSize: 13, color: Colors.error, marginBottom: Spacing.md },

  itemsRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    marginBottom: Spacing.sm,
  },
  itemsLabel: { fontSize: 14, fontWeight: '600', color: Colors.textPrimary },
  dot: { fontSize: 14, color: Colors.textTertiary, marginHorizontal: Spacing.xs },

  fieldGroup: { flexDirection: 'row', alignItems: 'center' },
  fieldLabel: {
    fontSize: 13,
    color: Colors.textSecondary,
    fontWeight: '500',
    marginRight: Spacing.xs,
  },
  fieldInputWrap: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: Colors.surfaceMuted,
    borderRadius: Radius.sm,
    paddingHorizontal: Spacing.sm,
    minWidth: 64,
  },
  fieldDollar: { fontSize: 13, color: Colors.textSecondary, fontWeight: '500' },
  fieldInput: {
    fontSize: 14,
    fontWeight: '700',
    color: Colors.textPrimary,
    fontVariant: ['tabular-nums'],
    width: 72,
    paddingVertical: 6,
    paddingHorizontal: 2,
  },

  totalsText: {
    fontSize: 13,
    color: Colors.textSecondary,
    marginBottom: Spacing.md,
  },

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
  ownerCardText: { flex: 1, marginRight: Spacing.sm },
  ownerLabel: { fontSize: 13, fontWeight: '600', color: Colors.primary },
  ownerLabelError: { color: Colors.error },
  ownerHint: { fontSize: 11, color: Colors.textSecondary, marginTop: 2 },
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

  retakeText: {
    fontSize: 13,
    fontWeight: '600',
    color: Colors.primary,
    textAlign: 'center',
  },
});
