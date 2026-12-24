// mobile/components/RupeeTotalField.tsx
//
// The rupee total of a split made without a receipt.
import { useEffect, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { BottomSheetTextInput } from '@gorhom/bottom-sheet';
import { formatMoney, parseAmount } from '@/lib/money';
import { Colors, Radius, Spacing } from '@/lib/theme';

interface Props {
  /** Paise; 0 until something valid is typed. */
  totalCents: number;
  onChangeTotalCents: (cents: number) => void;
}

const display = (cents: number) => (cents > 0 ? formatMoney(cents, 'INR').replace('₹', '') : '');

export function RupeeTotalField({ totalCents, onChangeTotalCents }: Props) {
  const [focused, setFocused] = useState(false);
  const [text, setText] = useState(display(totalCents));

  useEffect(() => {
    if (!focused) setText(display(totalCents));
  }, [totalCents, focused]);

  // Commits while typing, unlike the other money fields: everything below is
  // derived from this number, and the CTA is disabled until there is one.
  function handleChange(next: string) {
    setText(next);
    const amount = parseAmount(next);
    onChangeTotalCents(amount > 0 ? Math.round(amount * 100) : 0);
  }

  return (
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
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center', marginBottom: Spacing.md },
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
