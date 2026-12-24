import { ensureCurrentlyFocusedInput } from '@/lib/textInputState';

test('adds the method react-native-web lacks, backed by the field it does track', () => {
  const node = {};
  // Reads `this`, as react-native-web's own implementation does.
  const state = { node, currentlyFocusedField() { return this.node; } } as {
    currentlyFocusedField: () => unknown; currentlyFocusedInput?: () => unknown;
  };
  ensureCurrentlyFocusedInput(state);
  expect(state.currentlyFocusedInput!()).toBe(node);
});

test('leaves a native implementation alone', () => {
  const native = () => 'native';
  const state = { currentlyFocusedInput: native };
  ensureCurrentlyFocusedInput(state);
  expect(state.currentlyFocusedInput).toBe(native);
  expect(() => ensureCurrentlyFocusedInput(undefined)).not.toThrow();
});
