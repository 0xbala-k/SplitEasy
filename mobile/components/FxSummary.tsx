// mobile/components/FxSummary.tsx
//
// Shown whenever a split is in the receipt's currency rather than the
// charge's: the implied and market rates, and — when the pairing looks
// doubtful — the warning that must be confirmed before splitting.
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { Colors, Radius, Spacing } from '@/lib/theme';
import { ReferenceRate, formatRate } from '@/lib/fx';
import { ReceiptMatch } from '@/hooks/useReceiptMatch';

interface Props {
  impliedRate: number;
  reference: ReferenceRate | null;
  match: ReceiptMatch;
  /** What the user vouches for by ticking the warning. */
  confirmLabel: string;
  confirmed: boolean;
  onChangeConfirmed: (value: boolean) => void;
}

export function FxSummary({ impliedRate, reference, match, confirmLabel, confirmed, onChangeConfirmed }: Props) {
  return (
    <View style={styles.container}>
      <Text style={styles.rates}>
        Card rate {formatRate(impliedRate)}
        {reference ? ` · Market ${formatRate(reference.rate)}` : ''}
      </Text>
      {match.status === 'checking' && <Text style={styles.rates}>Checking the exchange rate…</Text>}
      {match.status === 'confirm' && (
        <Pressable
          style={styles.warning}
          onPress={() => onChangeConfirmed(!confirmed)}
          accessibilityRole="checkbox"
          accessibilityState={{ checked: confirmed }}
          accessibilityLabel={confirmLabel}
        >
          <View style={styles.warningText}>
            <Text style={styles.message}>{match.message}</Text>
            <Text style={styles.action}>{confirmLabel}</Text>
          </View>
          <View style={[styles.checkbox, confirmed && styles.checkboxOn]}>
            {confirmed && <Ionicons name="checkmark" size={13} color={Colors.textInverse} />}
          </View>
        </Pressable>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  container: { marginBottom: Spacing.md },
  rates: { fontSize: 12, color: Colors.textSecondary },
  warning: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: Colors.warningLight,
    borderRadius: Radius.md,
    padding: Spacing.md,
    marginTop: Spacing.sm,
  },
  // minWidth: 0 lets the message wrap on web instead of widening the row.
  warningText: { flex: 1, minWidth: 0, marginRight: Spacing.sm },
  message: { fontSize: 13, color: Colors.textPrimary },
  action: { fontSize: 13, fontWeight: '700', color: Colors.textPrimary, marginTop: 4 },
  checkbox: {
    width: 22,
    height: 22,
    borderRadius: Radius.sm,
    borderWidth: 1.5,
    borderColor: Colors.textSecondary,
    justifyContent: 'center',
    alignItems: 'center',
    backgroundColor: Colors.surface,
  },
  checkboxOn: { backgroundColor: Colors.primary, borderColor: Colors.primary },
});
