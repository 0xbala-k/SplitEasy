// mobile/components/CurrencyToggle.tsx
//
// "$ USD / ₹ INR" for a dollar charge: whether the split is in the charge's
// currency or in rupees.
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { currencySymbol } from '@/lib/money';
import { Colors, Radius, Spacing } from '@/lib/theme';

interface Props {
  label: string;
  currency: string;
  onChange: (currency: string) => void;
}

export function CurrencyToggle({ label, currency, onChange }: Props) {
  return (
    <View style={styles.row}>
      <Text style={styles.label}>{label}</Text>
      {['USD', 'INR'].map((c) => (
        <Pressable
          key={c}
          style={[styles.chip, currency === c && styles.chipActive]}
          onPress={() => onChange(c)}
          hitSlop={6}
          accessibilityRole="button"
          accessibilityState={{ selected: currency === c }}
          accessibilityLabel={`${label} ${c}`}
        >
          <Text style={[styles.text, currency === c && styles.textActive]}>
            {currencySymbol(c)} {c}
          </Text>
        </Pressable>
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center', marginBottom: Spacing.sm },
  label: { fontSize: 13, color: Colors.textSecondary, fontWeight: '500', marginRight: Spacing.xs },
  chip: {
    borderRadius: Radius.full,
    borderWidth: 1,
    borderColor: Colors.border,
    paddingVertical: 5,
    paddingHorizontal: Spacing.md,
    marginLeft: Spacing.xs,
  },
  chipActive: { backgroundColor: Colors.primary, borderColor: Colors.primary },
  text: { fontSize: 12, fontWeight: '600', color: Colors.textSecondary },
  textActive: { color: Colors.textInverse },
});
