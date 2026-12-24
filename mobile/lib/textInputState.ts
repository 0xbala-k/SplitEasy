// mobile/lib/textInputState.ts
//
// react-native-web's TextInput.State lacks currentlyFocusedInput(), which
// @gorhom/bottom-sheet calls at the top of its text input's blur handler. The
// call throws before our own onBlur runs, so on web every field that commits
// on blur (custom amounts, item prices, tax, tip) silently dropped what was
// typed. Supplying the missing method lets the handler finish.
import { TextInput } from 'react-native';

type FocusState = {
  currentlyFocusedInput?: () => unknown;
  currentlyFocusedField?: () => unknown;
};

export function ensureCurrentlyFocusedInput(state: FocusState | undefined): void {
  if (!state || typeof state.currentlyFocusedInput === 'function') return;
  state.currentlyFocusedInput = () => state.currentlyFocusedField?.() ?? null;
}

ensureCurrentlyFocusedInput(TextInput.State as FocusState | undefined);
