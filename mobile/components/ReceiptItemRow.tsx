// mobile/components/ReceiptItemRow.tsx
//
// One editable receipt line: name, price, delete, and who had it — either
// chips for an equal split or a unit count per person. Purely
// presentational (see Task 5 brief) — no store access; every edit is reported
// to the caller via callbacks, which applies it to `items` state in
// FriendPickerSheet (Task 6). Name/price fields follow the same
// local-state + commit-on-blur pattern as `CustomRow` in FriendPickerSheet.tsx.
import { memo, useEffect, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { BottomSheetTextInput } from '@gorhom/bottom-sheet';
import { Ionicons } from '@expo/vector-icons';
import { ReceiptItem, distribute, itemQuantity, unitsRemaining } from '@/lib/receipt';
import { currencySymbol, formatMoney, parseAmount } from '@/lib/money';
import { Colors, Radius, Spacing } from '@/lib/theme';

// A participant available for assignment, in display order: the owner first
// (label "You"), then each selected friend (label = display_name).
export interface ReceiptParticipant {
  id: string;
  label: string;
}

interface Props {
  item: ReceiptItem;
  participants: ReceiptParticipant[];
  currency: string;
  onChangeName: (itemId: string, name: string) => void;
  onChangePriceCents: (itemId: string, priceCents: number) => void;
  onDelete: (itemId: string) => void;
  onChangeAssignees: (itemId: string, assignees: string[]) => void;
  onToggleByCount: (itemId: string, byCount: boolean) => void;
  onChangeUnits: (itemId: string, participantId: string, count: number) => void;
  onChangeQuantity: (itemId: string, quantity: number) => void;
}

const MAX_UNITS = 999;

// A small whole-number stepper. Commits on every keystroke (unlike the money
// fields) so the "left to assign" count is live while typing.
function CountStepper({
  value, min, canIncrease = true, label, onChange,
}: {
  value: number;
  min: number;
  canIncrease?: boolean;
  label: string;
  onChange: (value: number) => void;
}) {
  const canDecrease = value > min;
  return (
    <View style={styles.stepper}>
      <Pressable
        style={({ pressed }) => [styles.stepBtn, pressed && styles.deleteBtnPressed]}
        onPress={() => onChange(value - 1)}
        disabled={!canDecrease}
        hitSlop={4}
        accessibilityRole="button"
        accessibilityLabel={`Decrease ${label}`}
      >
        <Ionicons name="remove" size={16} color={canDecrease ? Colors.textPrimary : Colors.textTertiary} />
      </Pressable>
      <BottomSheetTextInput
        style={styles.countInput}
        value={String(value)}
        onChangeText={(t) => {
          const typed = parseInt(t.replace(/\D/g, ''), 10);
          onChange(Math.min(MAX_UNITS, Math.max(min, Number.isNaN(typed) ? min : typed)));
        }}
        keyboardType="number-pad"
        selectTextOnFocus
        accessibilityLabel={label}
      />
      <Pressable
        style={({ pressed }) => [styles.stepBtn, pressed && styles.deleteBtnPressed]}
        onPress={() => onChange(value + 1)}
        disabled={!canIncrease}
        hitSlop={4}
        accessibilityRole="button"
        accessibilityLabel={`Increase ${label}`}
      >
        <Ionicons name="add" size={16} color={canIncrease ? Colors.textPrimary : Colors.textTertiary} />
      </Pressable>
    </View>
  );
}

function ReceiptItemRowImpl({
  item,
  participants,
  currency,
  onChangeName,
  onChangePriceCents,
  onDelete,
  onChangeAssignees,
  onToggleByCount,
  onChangeUnits,
  onChangeQuantity,
}: Props) {
  const [nameFocused, setNameFocused] = useState(false);
  const [nameText, setNameText] = useState(item.name);
  const [priceFocused, setPriceFocused] = useState(false);
  const [priceText, setPriceText] = useState((item.priceCents / 100).toFixed(2));

  useEffect(() => {
    if (!nameFocused) setNameText(item.name);
  }, [item.name, nameFocused]);

  useEffect(() => {
    if (!priceFocused) setPriceText((item.priceCents / 100).toFixed(2));
  }, [item.priceCents, priceFocused]);

  function handleNameBlur() {
    setNameFocused(false);
    const trimmed = nameText.trim();
    if (trimmed) {
      onChangeName(item.id, trimmed);
      setNameText(trimmed);
    } else {
      // Invalid (empty) — revert to the last-committed value, same as
      // CustomRow's handling of an unparsable amount.
      setNameText(item.name);
    }
  }

  function handlePriceBlur() {
    setPriceFocused(false);
    const parsed = parseAmount(priceText);
    if (!isNaN(parsed) && parsed >= 0) {
      const rounded = Math.round(parsed * 100) / 100;
      onChangePriceCents(item.id, Math.round(rounded * 100));
      setPriceText(rounded.toFixed(2));
    } else {
      setPriceText((item.priceCents / 100).toFixed(2));
    }
  }

  const allIds = participants.map((p) => p.id);
  const isAllAssigned = allIds.length > 0 && allIds.every((id) => item.assignees.includes(id));
  const byCount = item.units !== undefined;
  const quantity = itemQuantity(item);
  const remaining = unitsRemaining(item);
  const unassigned = byCount ? remaining !== 0 : item.assignees.length === 0;
  const unitCounts = participants.map((p) => item.units?.[p.id] ?? 0);
  // Exact shares once the counts add up; until then, what the units so far
  // come to at the unit price.
  const unitAmounts = remaining === 0
    ? distribute(item.priceCents, unitCounts)
    : unitCounts.map((c) => Math.round((item.priceCents * c) / quantity));

  function toggleAll() {
    onChangeAssignees(item.id, isAllAssigned ? [] : allIds);
  }

  function toggleParticipant(id: string) {
    const next = item.assignees.includes(id)
      ? item.assignees.filter((a) => a !== id)
      : [...item.assignees, id];
    onChangeAssignees(item.id, next);
  }

  const shareEach = item.assignees.length > 0 ? item.priceCents / item.assignees.length : 0;

  return (
    <View style={[styles.container, unassigned && styles.containerUnassigned]}>
      <View style={styles.fieldsRow}>
        <BottomSheetTextInput
          style={styles.nameInput}
          value={nameText}
          onChangeText={setNameText}
          onFocus={() => setNameFocused(true)}
          onBlur={handleNameBlur}
          placeholder="Item"
          placeholderTextColor={Colors.textTertiary}
          accessibilityLabel="Item name"
        />
        <View style={styles.priceWrap}>
          <Text style={styles.priceDollar}>{currencySymbol(currency)}</Text>
          <BottomSheetTextInput
            style={styles.priceInput}
            value={priceText}
            onChangeText={setPriceText}
            onFocus={() => setPriceFocused(true)}
            onBlur={handlePriceBlur}
            keyboardType="decimal-pad"
            selectTextOnFocus
            accessibilityLabel="Item price"
          />
        </View>
        <Pressable
          style={({ pressed }) => [styles.deleteBtn, pressed && styles.deleteBtnPressed]}
          onPress={() => onDelete(item.id)}
          accessibilityRole="button"
          accessibilityLabel={`Delete ${item.name || 'item'}`}
        >
          <Ionicons name="trash-outline" size={18} color={Colors.error} />
        </Pressable>
      </View>

      {byCount ? (
        <View>
          <View style={styles.countRow}>
            <Text style={styles.countName}>
              Quantity · {formatMoney(Math.round(item.priceCents / quantity), currency)} each
            </Text>
            <CountStepper
              value={quantity}
              min={1}
              canIncrease={quantity < MAX_UNITS}
              label="quantity"
              onChange={(q) => onChangeQuantity(item.id, q)}
            />
          </View>
          {participants.map((p, i) => (
            <View key={p.id} style={styles.countRow}>
              <Text style={styles.countName} numberOfLines={1}>{p.label}</Text>
              <Text style={styles.countAmount}>{formatMoney(unitAmounts[i], currency)}</Text>
              <CountStepper
                value={unitCounts[i]}
                min={0}
                canIncrease={remaining > 0}
                label={`units for ${p.label}`}
                onChange={(c) => onChangeUnits(item.id, p.id, c)}
              />
            </View>
          ))}
          <View style={styles.countRow}>
            <Text style={[styles.countStatus, unassigned && styles.hintError]}>
              {remaining === 0
                ? `All ${quantity} assigned`
                : remaining > 0
                ? `${remaining} of ${quantity} left to assign`
                : `${-remaining} more than ${quantity} assigned`}
            </Text>
            <Pressable
              onPress={() => onToggleByCount(item.id, false)}
              hitSlop={8}
              accessibilityRole="button"
              accessibilityLabel={`Split ${item.name || 'item'} equally`}
            >
              <Text style={styles.modeLink}>Split equally</Text>
            </Pressable>
          </View>
        </View>
      ) : (
        <View style={styles.chipsRow}>
          <Pressable
            style={[styles.chip, isAllAssigned && styles.chipActive]}
            onPress={toggleAll}
            accessibilityRole="button"
            accessibilityState={{ selected: isAllAssigned }}
            accessibilityLabel="Assign to everyone"
          >
            <Text style={[styles.chipText, isAllAssigned && styles.chipTextActive]}>All</Text>
          </Pressable>
          {participants.map((p) => {
            const active = item.assignees.includes(p.id);
            return (
              <Pressable
                key={p.id}
                style={[styles.chip, active && styles.chipActive]}
                onPress={() => toggleParticipant(p.id)}
                accessibilityRole="button"
                accessibilityState={{ selected: active }}
                accessibilityLabel={p.label}
              >
                <Text style={[styles.chipText, active && styles.chipTextActive]} numberOfLines={1}>
                  {p.label}
                </Text>
              </Pressable>
            );
          })}
          <Text style={[styles.hint, unassigned && styles.hintError]}>
            {unassigned
              ? 'Assign someone'
              : `${item.assignees.length} sharing · ${formatMoney(shareEach, currency)} ea`}
          </Text>
          <Pressable
            style={styles.byCountBtn}
            onPress={() => onToggleByCount(item.id, true)}
            hitSlop={8}
            accessibilityRole="button"
            accessibilityLabel={`Split ${item.name || 'item'} by count`}
          >
            <Text style={styles.modeLink}>{quantity > 1 ? `×${quantity} · By count` : 'By count'}</Text>
          </Pressable>
        </View>
      )}
    </View>
  );
}

// Custom comparator (rather than the default shallow-props compare) so this
// row only re-renders when its own item or the participant list changes —
// not when sibling rows' callbacks are re-created on every parent render.
function areEqual(prev: Props, next: Props): boolean {
  if (prev.item !== next.item || prev.currency !== next.currency) return false;
  if (prev.participants.length !== next.participants.length) return false;
  for (let i = 0; i < prev.participants.length; i++) {
    if (prev.participants[i].id !== next.participants[i].id) return false;
    if (prev.participants[i].label !== next.participants[i].label) return false;
  }
  return true;
}

export const ReceiptItemRow = memo(ReceiptItemRowImpl, areEqual);

const styles = StyleSheet.create({
  container: {
    backgroundColor: Colors.surfaceMuted,
    borderRadius: Radius.md,
    paddingVertical: Spacing.sm,
    paddingHorizontal: Spacing.md,
    marginBottom: Spacing.xs,
  },
  containerUnassigned: { backgroundColor: Colors.errorLight },

  fieldsRow: {
    flexDirection: 'row',
    alignItems: 'center',
    marginBottom: Spacing.sm,
  },
  // On web an <input> has an intrinsic width that flex will not shrink below:
  // minWidth 0 here and a fixed price width keep the delete button on screen.
  nameInput: {
    flex: 1,
    minWidth: 0,
    fontSize: 15,
    fontWeight: '500',
    color: Colors.textPrimary,
    marginRight: Spacing.sm,
    paddingVertical: 4,
  },
  priceWrap: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: Colors.surface,
    borderRadius: Radius.sm,
    borderWidth: 1,
    borderColor: Colors.border,
    paddingHorizontal: Spacing.sm,
    marginRight: Spacing.sm,
    minWidth: 72,
  },
  priceDollar: { fontSize: 14, color: Colors.textSecondary, fontWeight: '500' },
  priceInput: {
    fontSize: 15,
    fontWeight: '700',
    color: Colors.textPrimary,
    fontVariant: ['tabular-nums'],
    width: 76,
    textAlign: 'right',
    paddingVertical: 4,
    paddingHorizontal: 2,
  },
  deleteBtn: {
    width: 32,
    height: 32,
    borderRadius: Radius.sm,
    justifyContent: 'center',
    alignItems: 'center',
  },
  deleteBtnPressed: { backgroundColor: Colors.border },

  chipsRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
  },
  chip: {
    borderRadius: Radius.full,
    borderWidth: 1,
    borderColor: Colors.border,
    backgroundColor: Colors.surface,
    paddingVertical: 5,
    paddingHorizontal: Spacing.sm,
    marginRight: Spacing.xs,
    marginBottom: Spacing.xs,
    maxWidth: 120,
  },
  chipActive: { backgroundColor: Colors.primary, borderColor: Colors.primary },
  chipText: { fontSize: 12, fontWeight: '600', color: Colors.textSecondary },
  chipTextActive: { color: Colors.textInverse },

  hint: {
    fontSize: 11,
    color: Colors.textTertiary,
    marginBottom: Spacing.xs,
  },
  byCountBtn: { marginLeft: 'auto', paddingLeft: Spacing.sm, marginBottom: Spacing.xs },
  modeLink: { fontSize: 12, fontWeight: '600', color: Colors.primary },

  countRow: { flexDirection: 'row', alignItems: 'center', minHeight: 36 },
  // minWidth 0 lets a long name truncate on web rather than push the stepper off.
  countName: { flex: 1, minWidth: 0, fontSize: 13, color: Colors.textSecondary, marginRight: Spacing.sm },
  countAmount: {
    fontSize: 13,
    fontWeight: '600',
    color: Colors.textPrimary,
    fontVariant: ['tabular-nums'],
    marginRight: Spacing.sm,
  },
  countStatus: { flex: 1, minWidth: 0, fontSize: 12, color: Colors.success, fontWeight: '600' },
  stepper: { flexDirection: 'row', alignItems: 'center' },
  stepBtn: {
    width: 30,
    height: 30,
    borderRadius: Radius.sm,
    borderWidth: 1,
    borderColor: Colors.border,
    backgroundColor: Colors.surface,
    justifyContent: 'center',
    alignItems: 'center',
  },
  countInput: {
    width: 40,
    fontSize: 15,
    fontWeight: '700',
    color: Colors.textPrimary,
    textAlign: 'center',
    paddingVertical: 4,
  },
  hintError: { color: Colors.error, fontWeight: '600' },
});
