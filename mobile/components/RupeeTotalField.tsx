// mobile/components/RupeeTotalField.tsx
//
// The rupee total of a split made without a receipt: converted from the charge
// where a rate is known, and always editable.
import { useEffect, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { BottomSheetTextInput } from '@gorhom/bottom-sheet';
import { formatMoney, parseAmount } from '@/lib/money';
import { Colors, Radius, Spacing } from '@/lib/theme';

interface Props {
  /** Paise; 0 until something valid is typed. */
  totalCents: number;
  onChangeTotalCents: (cents: number) => void;
  /** Where the number came from, or why there is none. */
  note: string | null;
}

const display = (cents: number) => (cents > 0 ? formatMoney(cents, 'INR').replace('₹', '') : '');

export function RupeeTotalField({ totalCents, onChangeTotalCents, note }: Props) {
  const [focused, setFocused] = useState(false);
  const [text, setText] = useState(display(totalCents));

  useEffect(() => {
    // Leaves typing alone, but lets a conversion that arrives late fill a
    // field that was focused and is still empty.
    setText((t) => (!focused || t === '' ? display(totalCents) : t));
  }, [totalCents, focused]);

  // Commits while typing, unlike the other money fields: everything below is
  // derived from this number, and the CTA is disabled until there is one.
  function handleChange(next: string) {
    setText(next);
    const amount = parseAmount(next);
    onChangeTotalCents(amount > 0 ? Math.round(amount * 100) : 0);
  }

  return (
    <View style={styles.container}>
      <View style={styles.row}>
        <Text style={styles.label}>Total in rupees</Text>
        <View style={styles.inputWrap}>
          <Text style={styles.symbol}>₹</Text>
          <BottomSheetTextInput
            style={styles.input}
            value={text}
            onChangeText={handleChange}
            onFocus={() => setFocused(true)}
            onBlur={() => setFocused(false)}
            placeholder="0.00"
            placeholderTextColor={Colors.textTertiary}
            keyboardType="decimal-pad"
            selectTextOnFocus
            accessibilityLabel="Total in rupees"
          />
        </View>
      </View>
      {note && <Text style={styles.note}>{note}</Text>}
    </View>
  );
}

const styles = StyleSheet.create({
  container: { marginBottom: Spacing.md },
  row: { flexDirection: 'row', alignItems: 'center' },
  note: { fontSize: 12, color: Colors.textSecondary, marginTop: Spacing.xs },
  label: { flex: 1, minWidth: 0, fontSize: 14, fontWeight: '600', color: Colors.textPrimary },
  inputWrap: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: Colors.surfaceMuted,
    borderRadius: Radius.sm,
    paddingHorizontal: Spacing.md,
  },
  symbol: { fontSize: 16, color: Colors.textSecondary, fontWeight: '500' },
  // A fixed width: on web an input otherwise keeps its intrinsic one.
  input: {
    width: 120,
    fontSize: 17,
    fontWeight: '700',
    color: Colors.textPrimary,
    fontVariant: ['tabular-nums'],
    textAlign: 'right',
    paddingVertical: 8,
  },
});
