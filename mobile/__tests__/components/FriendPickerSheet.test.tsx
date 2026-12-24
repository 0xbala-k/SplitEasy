// mobile/__tests__/components/FriendPickerSheet.test.tsx
jest.mock('@gorhom/bottom-sheet', () => {
  const React = require('react');
  const actual = require('@gorhom/bottom-sheet/mock');

  // The library's own test mock renders `children` only and silently drops
  // `footerComponent`, so the CTA (now rendered via `footerComponent` +
  // `BottomSheetFooter`) would never appear in the tree. Extend the mock's
  // BottomSheetModal to also render the footer, and stub BottomSheetFooter
  // as a passthrough.
  class BottomSheetModal extends actual.BottomSheetModal {
    render() {
      const content = super.render();
      const Footer = this.props.footerComponent;
      if (!Footer) return content;
      return React.createElement(
        React.Fragment,
        null,
        content,
        React.createElement(Footer, { animatedFooterPosition: { value: 0 } })
      );
    }
  }

  return {
    ...actual,
    BottomSheetModal,
    BottomSheetFooter: ({ children }: { children: React.ReactNode }) => children,
  };
});
// Mutable so the footer-clearance test below can simulate a device with a
// home indicator; every other test in this file relies on the zero default.
let mockInsets = { top: 0, bottom: 0, left: 0, right: 0 };
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => mockInsets,
}));
jest.mock('@/lib/db');
// Keep SplitwiseAuthError real (the component uses `instanceof`); mock the calls.
jest.mock('@/lib/splitwise', () => ({
  ...jest.requireActual('@/lib/splitwise'),
  createExpense: jest.fn(),
  updateExpense: jest.fn(),
  deleteExpense: jest.fn(),
  getExpense: jest.fn(),
  getGroups: jest.fn(),
}));
jest.mock('@/stores/friendStore', () => ({ useFriendStore: jest.fn() }));
jest.mock('@/stores/authStore', () => ({ useAuthStore: jest.fn() }));
jest.mock('@/stores/transactionStore', () => ({ useTransactionStore: jest.fn() }));
jest.mock('@/components/ToastProvider', () => ({ useToast: () => ({ show: jest.fn() }) }));
jest.mock('@/lib/receiptScan', () => ({ scanReceipt: jest.fn() }));
jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock')
);
jest.mock('@/lib/fx', () => ({ ...jest.requireActual('@/lib/fx'), fetchReferenceRate: jest.fn() }));
// The queue's actual flush logic (network calls, retry bookkeeping) is
// covered by splitwiseQueue's own tests (Task 13) — here it's fire-and-forget
// noise from the component's perspective, so stub it out.
jest.mock('@/lib/splitwiseQueue', () => ({ flushQueue: jest.fn() }));

import { StyleSheet } from 'react-native';
import { act, render, fireEvent, screen, waitFor } from '@testing-library/react-native';
import { FriendPickerSheet } from '@/components/FriendPickerSheet';
import * as db from '@/lib/db';
import * as splitwise from '@/lib/splitwise';
import * as receiptScan from '@/lib/receiptScan';
import { flushQueue } from '@/lib/splitwiseQueue';
import { useFriendStore } from '@/stores/friendStore';
import { useAuthStore } from '@/stores/authStore';
import { useTransactionStore } from '@/stores/transactionStore';
import { useGroupStore } from '@/stores/groupStore';
import { SplitDecision, SplitwiseGroup, Transaction } from '@/lib/types';
import { Spacing } from '@/lib/theme';
import { fetchReferenceRate } from '@/lib/fx';
import { rupeeCharge, rupeeReceipt, rupeeReference } from '@/__fixtures__/rupeeReceipt';

const mockGetExpense = splitwise.getExpense as jest.Mock;
const mockGetGroups = splitwise.getGroups as jest.Mock;
const mockUpdateExpense = splitwise.updateExpense as jest.Mock;
const mockUpsert = db.upsertSplitDecision as jest.Mock;
const mockCreateExpense = splitwise.createExpense as jest.Mock;
const mockScanReceipt = receiptScan.scanReceipt as jest.Mock;
const mockEnqueueOp = db.enqueueOp as jest.Mock;
const mockFlushQueue = flushQueue as jest.Mock;
const mockCommitCombined = jest.fn();
// useAuthStore is mocked as a bare hook (jest.fn()); the outer catch's
// SplitwiseAuthError branch calls the real store's static `.getState()`
// accessor, so the mock needs one too — backed by a small mutable object so
// a test can assert reportAuthFailure actually flipped tokenValid.
let mockAuthState: { user_id: string | null; tokenValid: boolean };

// The create path (Task 14) no longer calls createExpense synchronously — it
// enqueues a `create` op whose JSON-serialized payload carries the params
// that used to go straight to the API. Tests that used to assert against
// mockCreateExpense's call args now assert against this instead.
function lastEnqueuedPayload(): Record<string, unknown> {
  const calls = mockEnqueueOp.mock.calls;
  const [op] = calls[calls.length - 1];
  return JSON.parse(op.payload);
}

const tx: Transaction = {
  id: 'tx1',
  merchant_name: 'Amazon',
  amount: 20,
  currency: 'USD',
  date: '2026-06-10',
  status: 'split',
  pending: false,
  created_at: '2026-06-10T10:00:00Z',
};

const decision: SplitDecision = {
  id: 'sd1',
  transaction_id: 'tx1',
  splitwise_expense_id: 'exp1',
  friend_ids: ['2'],
  friend_names: ['Sam'],
  amount_each: 10,
  created_at: '2026-06-10T10:00:00Z',
};

function renderEdit(openToken = 1, onSuccess = jest.fn()) {
  return render(
    <FriendPickerSheet
      transaction={tx}
      mode="edit"
      editDecision={decision}
      openToken={openToken}
      onSuccess={onSuccess}
    />
  );
}

beforeEach(() => {
  jest.clearAllMocks();
  mockInsets = { top: 0, bottom: 0, left: 0, right: 0 };
  (useFriendStore as jest.Mock).mockReturnValue({
    friends: [{ id: '2', display_name: 'Sam', avatar_url: null }],
    isLoading: false,
  });
  mockAuthState = { user_id: '1', tokenValid: true };
  (useAuthStore as jest.Mock).mockImplementation((sel) => sel(mockAuthState));
  (useAuthStore as unknown as { getState: jest.Mock }).getState = jest.fn(() => ({
    ...mockAuthState,
    reportAuthFailure: () => { mockAuthState.tokenValid = false; },
  }));
  mockCommitCombined.mockReset().mockResolvedValue(undefined);
  (useTransactionStore as jest.Mock).mockImplementation((sel) =>
    sel({ markSplit: jest.fn(), commitCombinedSplit: mockCommitCombined })
  );
  mockGetExpense.mockResolvedValue({ shares: { '1': 10, '2': 10 }, groupId: null });
  mockUpdateExpense.mockResolvedValue({ amount_each: 10 });
  mockUpsert.mockResolvedValue(undefined);
  mockCreateExpense.mockResolvedValue({ expense_id: 'expNew', amount_each: 10 });
  (db.getSplitDecision as jest.Mock).mockResolvedValue(null);
  mockEnqueueOp.mockResolvedValue(undefined);
  mockFlushQueue.mockResolvedValue(undefined);
  // The picker's own load effect (Task 2) reads/refreshes the group store
  // alongside the friend store. Give it harmless defaults everywhere so
  // tests outside the "groups" describe block below — which don't care
  // about groups at all — don't hit the real network implementation or
  // leak group state between tests.
  (db.getCachedGroups as jest.Mock).mockResolvedValue([]);
  (db.replaceCachedGroups as jest.Mock).mockResolvedValue(undefined);
  mockGetGroups.mockResolvedValue([]);
  useGroupStore.setState({ groups: [], isLoading: false, isStale: false });
});

test('edit mode pre-fills from the existing Splitwise expense', async () => {
  renderEdit();
  await waitFor(() => expect(mockGetExpense).toHaveBeenCalledWith('exp1'));
});

test('saving an edit updates the Splitwise expense and the local decision', async () => {
  const onSuccess = jest.fn();
  renderEdit(1, onSuccess);
  await waitFor(() => expect(mockGetExpense).toHaveBeenCalled());

  fireEvent.press(screen.getByLabelText('Add split to Splitwise'));

  await waitFor(() => expect(mockUpdateExpense).toHaveBeenCalledTimes(1));
  expect(mockUpdateExpense).toHaveBeenCalledWith(
    'exp1',
    expect.objectContaining({ amount: 20, friendIds: ['2'], currentUserId: '1' })
  );
  expect(mockUpsert).toHaveBeenCalledWith(
    expect.objectContaining({ transaction_id: 'tx1', splitwise_expense_id: 'exp1', id: 'sd1' })
  );
  expect(onSuccess).toHaveBeenCalledWith(10);
});

test('the CTA is reusable after a successful save (submitting is reset)', async () => {
  renderEdit();
  await waitFor(() => expect(mockGetExpense).toHaveBeenCalled());

  fireEvent.press(screen.getByLabelText('Add split to Splitwise'));
  await waitFor(() => expect(mockUpdateExpense).toHaveBeenCalledTimes(1));

  // Re-query rather than reuse the pre-press node: the CTA is rendered via
  // `footerComponent`, which the (real) library instantiates as a component
  // type, so a `submitting` flip — an intentional dep of the memoized
  // renderer — remounts the footer subtree with a fresh instance.
  fireEvent.press(screen.getByLabelText('Add split to Splitwise'));
  await waitFor(() => expect(mockUpdateExpense).toHaveBeenCalledTimes(2));
});

test('an edit-path Splitwise auth failure reports to authStore', async () => {
  mockUpdateExpense.mockRejectedValue(new splitwise.SplitwiseAuthError());
  renderEdit();
  await waitFor(() => expect(mockGetExpense).toHaveBeenCalled());

  fireEvent.press(screen.getByLabelText('Add split to Splitwise'));

  await waitFor(() => expect(mockUpdateExpense).toHaveBeenCalledTimes(1));
  expect(useAuthStore.getState().tokenValid).toBe(false);
});

test('re-presenting (openToken change) re-runs the pre-fill', async () => {
  const { rerender } = renderEdit(1);
  await waitFor(() => expect(mockGetExpense).toHaveBeenCalledTimes(1));

  rerender(
    <FriendPickerSheet
      transaction={tx}
      mode="edit"
      editDecision={decision}
      openToken={2}
      onSuccess={jest.fn()}
    />
  );
  await waitFor(() => expect(mockGetExpense).toHaveBeenCalledTimes(2));
});

test('edit mode pre-fills the title from the decision description', async () => {
  render(
    <FriendPickerSheet
      transaction={tx}
      mode="edit"
      editDecision={{ ...decision, description: 'Weekend trip' }}
      openToken={1}
      onSuccess={jest.fn()}
    />
  );
  await waitFor(() => expect(screen.getByDisplayValue('Weekend trip')).toBeTruthy());
});

test('combine create sums amounts and commits one decision row per member atomically', async () => {
  const members: Transaction[] = [
    { ...tx, id: 'txA', merchant_name: 'Starbucks', amount: 5 },
    { ...tx, id: 'txB', merchant_name: 'Uber', amount: 15 },
  ];
  const onSuccess = jest.fn();
  render(
    <FriendPickerSheet
      transaction={null}
      combineTransactions={members}
      openToken={1}
      onSuccess={onSuccess}
    />
  );

  fireEvent.press(screen.getByLabelText('Sam'));
  fireEvent.press(screen.getByLabelText('Add split to Splitwise'));

  await waitFor(() => expect(mockCommitCombined).toHaveBeenCalledTimes(1));
  const decisions = mockCommitCombined.mock.calls[0][0];
  expect(decisions).toHaveLength(2);
  expect(decisions).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ transaction_id: 'txA', splitwise_expense_id: null, description: 'Starbucks, Uber' }),
      expect.objectContaining({ transaction_id: 'txB', splitwise_expense_id: null, description: 'Starbucks, Uber' }),
    ])
  );
  // The push is queued (anchored on the first member) and kicked off, but the
  // remote call itself is not this component's job — that's flushQueue's.
  expect(mockEnqueueOp).toHaveBeenCalledTimes(1);
  expect(mockEnqueueOp).toHaveBeenCalledWith(
    expect.objectContaining({ op_type: 'create', transaction_id: 'txA', expense_id: null })
  );
  expect(lastEnqueuedPayload()).toEqual(
    expect.objectContaining({
      amount: 20,
      description: 'Starbucks, Uber',
      combinedTransactionIds: ['txA', 'txB'],
    })
  );
  expect(mockFlushQueue).toHaveBeenCalledTimes(1);
  expect(mockCreateExpense).not.toHaveBeenCalled();
  expect(onSuccess).toHaveBeenCalledWith(10);
});

test('combine create does not queue a push when the local commit fails', async () => {
  mockCommitCombined.mockRejectedValue(new Error('DB_FAIL'));
  const members: Transaction[] = [
    { ...tx, id: 'txA', merchant_name: 'Starbucks', amount: 5 },
    { ...tx, id: 'txB', merchant_name: 'Uber', amount: 15 },
  ];
  render(
    <FriendPickerSheet transaction={null} combineTransactions={members} openToken={1} onSuccess={jest.fn()} />
  );

  fireEvent.press(screen.getByLabelText('Sam'));
  fireEvent.press(screen.getByLabelText('Add split to Splitwise'));

  await waitFor(() => expect(mockCommitCombined).toHaveBeenCalledTimes(1));
  // Nothing is queued or pushed when the local commit itself fails — unlike
  // the old remote-first flow, there is no remote expense to roll back here,
  // since the local commit now runs before anything reaches Splitwise.
  expect(mockEnqueueOp).not.toHaveBeenCalled();
  expect(mockFlushQueue).not.toHaveBeenCalled();
  expect(mockCreateExpense).not.toHaveBeenCalled();
});

test('combine edit upserts one row per member, reusing the decision id for its own row', async () => {
  const members: Transaction[] = [
    { ...tx, id: 'txA', merchant_name: 'Starbucks', amount: 5 },
    { ...tx, id: 'txB', merchant_name: 'Uber', amount: 15 },
  ];
  const onSuccess = jest.fn();
  render(
    <FriendPickerSheet
      transaction={null}
      combineTransactions={members}
      mode="edit"
      editDecision={{ ...decision, transaction_id: 'txA' }}
      openToken={1}
      onSuccess={onSuccess}
    />
  );

  await waitFor(() => expect(mockGetExpense).toHaveBeenCalled());
  fireEvent.press(screen.getByLabelText('Add split to Splitwise'));

  await waitFor(() => expect(mockUpdateExpense).toHaveBeenCalledTimes(1));
  expect(mockUpdateExpense).toHaveBeenCalledWith('exp1', expect.objectContaining({ amount: 20 }));
  await waitFor(() => expect(mockUpsert).toHaveBeenCalledTimes(2));
  expect(mockUpsert).toHaveBeenCalledWith(
    expect.objectContaining({ id: 'sd1', transaction_id: 'txA', splitwise_expense_id: 'exp1' })
  );
  expect(mockUpsert).toHaveBeenCalledWith(
    expect.objectContaining({ transaction_id: 'txB', splitwise_expense_id: 'exp1' })
  );
  expect(onSuccess).toHaveBeenCalledWith(10);
});

test('single create passes the edited title as the description', async () => {
  render(
    <FriendPickerSheet transaction={{ ...tx, status: 'new' }} openToken={1} onSuccess={jest.fn()} />
  );
  fireEvent.changeText(screen.getByLabelText('Split title'), 'Groceries');
  fireEvent.press(screen.getByLabelText('Sam'));
  fireEvent.press(screen.getByLabelText('Add split to Splitwise'));

  await waitFor(() => expect(mockCommitCombined).toHaveBeenCalledTimes(1));
  expect(mockCommitCombined.mock.calls[0][0]).toEqual([
    expect.objectContaining({ transaction_id: 'tx1', description: 'Groceries' }),
  ]);
  await waitFor(() => expect(mockEnqueueOp).toHaveBeenCalledTimes(1));
  expect(lastEnqueuedPayload()).toEqual(expect.objectContaining({ description: 'Groceries' }));
});

// Local-first create (Task 14): previously the create branch was remote-first
// (create on Splitwise, then commit locally), so an unreachable Splitwise API
// meant the split was never created at all — the catch block just showed a
// toast and discarded the user's work. Now the split commits locally first,
// with a null expense id, and the push to Splitwise is queued and retried
// separately (fire-and-forget), so a Splitwise outage no longer loses data.
test('keeps the split locally and queues the push when Splitwise is down', async () => {
  mockCreateExpense.mockRejectedValue(new splitwise.SplitwiseAuthError());
  const onSuccess = jest.fn();
  render(
    <FriendPickerSheet transaction={{ ...tx, status: 'new' }} openToken={1} onSuccess={onSuccess} />
  );
  fireEvent.press(screen.getByLabelText('Sam'));
  fireEvent.press(screen.getByLabelText('Add split to Splitwise'));

  await waitFor(() => expect(mockEnqueueOp).toHaveBeenCalled());
  // The work must survive: previously the remote failure discarded it entirely.
  expect(mockCommitCombined).toHaveBeenCalled();
  const [[decisions]] = mockCommitCombined.mock.calls;
  expect(decisions[0].splitwise_expense_id).toBeNull();
  expect(onSuccess).toHaveBeenCalled();
});

// Fix round: the create branch used to store a naive equal division
// (effectiveTotal / (friendIds.length + 1)) as amount_each, ignoring
// friendShares entirely — wrong for any non-symmetric custom/receipt split.
// amount_each must instead be the owner's actual owed share (amount minus
// the sum of friend shares), matching buildExpenseBody's math exactly, since
// nothing later reconciles this value against the server's response.
test('local-first create stores the owner\'s actual owed share for an uneven custom split, not a naive equal split', async () => {
  // Splitwise unreachable: forces the local-first/queued path (though the
  // create branch is unconditionally local-first regardless).
  mockCreateExpense.mockRejectedValue(new splitwise.SplitwiseAuthError());
  render(
    <FriendPickerSheet
      transaction={{ ...tx, id: 'txU1', amount: 100, status: 'new' }}
      openToken={1}
      onSuccess={jest.fn()}
    />
  );
  fireEvent.press(screen.getByLabelText('Sam'));
  fireEvent.press(screen.getByText('Custom'));

  const amountInput = screen.getByLabelText("Sam's share amount");
  fireEvent.changeText(amountInput, '30.00');
  fireEvent(amountInput, 'blur');

  fireEvent.press(screen.getByLabelText('Add split to Splitwise'));

  await waitFor(() => expect(mockCommitCombined).toHaveBeenCalledTimes(1));
  const [[decisions]] = mockCommitCombined.mock.calls;
  // Owner's true owed share = amount - sum(friendShares) = 100 - 30 = 70.
  // A naive equal division would have wrongly stored 100 / 2 = 50.
  expect(decisions[0].amount_each).toBe(70);
  expect(lastEnqueuedPayload()).toEqual(
    expect.objectContaining({ amount: 100, friendShares: { '2': 30 } })
  );
});

// Regression: the CTA lives in the sheet's pinned footer, which the library
// renders as a component type — so `renderFooter` is memoized on a narrow dep
// list to avoid remounting the footer subtree on every keystroke. Editing the
// title AFTER selecting a friend leaves `ctaDisabled` unchanged, so the footer
// is not recreated; the press handler must still see the current title rather
// than the closure captured when the CTA last became enabled.
test('create uses the title edited after the CTA became enabled', async () => {
  render(
    <FriendPickerSheet transaction={{ ...tx, status: 'new' }} openToken={1} onSuccess={jest.fn()} />
  );
  // Order matters: selecting first is what flips `ctaDisabled` and freezes the
  // memoized footer. Reversing these two lines makes this test pass either way.
  fireEvent.press(screen.getByLabelText('Sam'));
  fireEvent.changeText(screen.getByLabelText('Split title'), 'Late edit');
  fireEvent.press(screen.getByLabelText('Add split to Splitwise'));

  await waitFor(() => expect(mockEnqueueOp).toHaveBeenCalledTimes(1));
  expect(lastEnqueuedPayload()).toEqual(expect.objectContaining({ description: 'Late edit' }));
});

// Regression: the sheet renders null until it has a transaction, so every hook
// must run before that bail-out. When it didn't, the render that first supplied
// a transaction — i.e. tapping Split — added a hook the previous render lacked
// and React tore the whole tree down (blank white screen on the PWA).
test('going from no transaction to a transaction does not change the hook count', () => {
  const { rerender } = render(
    <FriendPickerSheet transaction={null} openToken={0} onSuccess={jest.fn()} />
  );
  expect(screen.queryByLabelText('Split title')).toBeNull();

  expect(() =>
    rerender(
      <FriendPickerSheet
        transaction={{ ...tx, status: 'new' }}
        openToken={1}
        onSuccess={jest.fn()}
      />
    )
  ).not.toThrow();

  expect(screen.getByLabelText('Split title').props.value).toBe('Amazon');
});

test('passes groupId through to the queued create payload when set', async () => {
  render(
    <FriendPickerSheet
      transaction={{ ...tx, status: 'new' }}
      groupId="55"
      openToken={1}
      onSuccess={jest.fn()}
    />
  );
  fireEvent.press(screen.getByLabelText('Sam'));
  fireEvent.press(screen.getByLabelText('Add split to Splitwise'));
  await waitFor(() => expect(mockEnqueueOp).toHaveBeenCalledTimes(1));
  expect(lastEnqueuedPayload()).toEqual(expect.objectContaining({ groupId: '55' }));
});

test('sorts group members ahead of other friends without hiding non-members', async () => {
  // Store order is Sam-then-Zoe and Zoe is the group member, so this only
  // passes once the groupMemberIds sort actually runs — with the fix absent,
  // the assertion below would see ['Sam', 'Zoe'] (the store's own order) and
  // fail, unlike a fixture that already happens to match the sorted output.
  (useFriendStore as jest.Mock).mockReturnValue({
    friends: [
      { id: '2', display_name: 'Sam', avatar_url: null },
      { id: '3', display_name: 'Zoe', avatar_url: null },
    ],
    isLoading: false,
  });
  render(
    <FriendPickerSheet
      transaction={{ ...tx, status: 'new' }}
      groupId="55"
      groupMemberIds={['3']}
      openToken={1}
      onSuccess={jest.fn()}
    />
  );
  const names = screen.getAllByRole('checkbox').map((el) => el.props.accessibilityLabel);
  expect(names).toEqual(['Zoe', 'Sam']);
});

// --- Receipt split mode ---------------------------------------------------
//
// One $30 item, $3 tax, $6 tip, split between the owner and Sam (the only
// selected friend, id '2' — so "everyone" for the item's assignees is
// exactly [owner, '2']). Worked by hand against lib/receipt.ts's algorithm:
//   - item ($30 = 3000c) split 1/1 between 2 participants -> 1500c/1500c
//     (distribute() gives an exact even split here, no remainder).
//   - tax ($3 = 300c) weighted by item subtotal, which is 1500/1500 (equal
//     weights) -> 150c/150c.
//   - tip ($6 = 600c) split equally across the 2 participants -> 300c/300c.
//   - Sam's total: 1500 + 150 + 300 = 1950c = $19.50.
// Receipt total = 3000 + 300 + 600 = 3900c = $39.00.
const scannedReceipt = {
  merchant: 'Cafe',
  items: [{ name: 'Pizza', quantity: 1, price_cents: 3000 }],
  subtotal_cents: 3000,
  tax_cents: 300,
  tip_cents: 600,
  total_cents: 3900,
};

test('the Receipt segment is hidden until a friend is selected', () => {
  render(<FriendPickerSheet transaction={{ ...tx, status: 'new' }} openToken={1} onSuccess={jest.fn()} />);
  expect(screen.queryByText('Receipt')).toBeNull();

  fireEvent.press(screen.getByLabelText('Sam'));
  expect(screen.getByText('Receipt')).toBeTruthy();
});

test('the Receipt segment never appears for combined splits, even with a friend selected', () => {
  const members: Transaction[] = [
    { ...tx, id: 'txA', merchant_name: 'Starbucks', amount: 5 },
    { ...tx, id: 'txB', merchant_name: 'Uber', amount: 15 },
  ];
  render(
    <FriendPickerSheet transaction={null} combineTransactions={members} openToken={1} onSuccess={jest.fn()} />
  );
  fireEvent.press(screen.getByLabelText('Sam'));
  // The segmented control itself is present (Equal/Custom) - Receipt is the
  // one option specifically withheld for combined splits.
  expect(screen.getByText('Equal')).toBeTruthy();
  expect(screen.queryByText('Receipt')).toBeNull();
});

test('tapping Receipt enters the capture stage; Skip advances to assign with no items', async () => {
  render(<FriendPickerSheet transaction={{ ...tx, status: 'new' }} openToken={1} onSuccess={jest.fn()} />);
  fireEvent.press(screen.getByLabelText('Sam'));
  fireEvent.press(screen.getByText('Receipt'));

  expect(screen.getByLabelText('Choose photo')).toBeTruthy();
  expect(screen.getByLabelText('Skip, enter items manually')).toBeTruthy();

  fireEvent.press(screen.getByLabelText('Skip, enter items manually'));

  expect(await screen.findByText('No items yet. Tap “Add item” to enter one manually.')).toBeTruthy();
  expect(screen.getByLabelText('Add item')).toBeTruthy();
});

test('a failed scan (parse error) still lands on assign with zero items and does not throw', async () => {
  mockScanReceipt.mockResolvedValue({ status: 'failed', reason: 'parse' });
  render(<FriendPickerSheet transaction={{ ...tx, status: 'new' }} openToken={1} onSuccess={jest.fn()} />);
  fireEvent.press(screen.getByLabelText('Sam'));
  fireEvent.press(screen.getByText('Receipt'));

  expect(() => fireEvent.press(screen.getByLabelText('Choose photo'))).not.toThrow();

  expect(await screen.findByText('No items yet. Tap “Add item” to enter one manually.')).toBeTruthy();
  expect(mockScanReceipt).toHaveBeenCalledWith('library');
});

test('an item with no assignees disables the CTA', async () => {
  mockScanReceipt.mockResolvedValue({ status: 'ok', receipt: scannedReceipt });
  render(
    <FriendPickerSheet
      transaction={{ ...tx, id: 'txR5', amount: 39, status: 'new' }}
      openToken={1}
      onSuccess={jest.fn()}
    />
  );
  fireEvent.press(screen.getByLabelText('Sam'));
  fireEvent.press(screen.getByText('Receipt'));
  fireEvent.press(screen.getByLabelText('Choose photo'));

  // The scanned item lands unassigned - confirm it rendered before asserting.
  await screen.findByLabelText('Assign to everyone');
  // Pressable translates `disabled` into `accessibilityState.disabled` on the
  // rendered host node rather than forwarding the raw `disabled` prop.
  expect(screen.getByLabelText('Add split to Splitwise').props.accessibilityState.disabled).toBe(true);
});

test('queues the create with the reconciled receipt shares when the receipt total matches the charge', async () => {
  mockScanReceipt.mockResolvedValue({ status: 'ok', receipt: scannedReceipt });
  render(
    <FriendPickerSheet
      transaction={{ ...tx, id: 'txR4', amount: 39, status: 'new' }}
      openToken={1}
      onSuccess={jest.fn()}
    />
  );
  fireEvent.press(screen.getByLabelText('Sam'));
  fireEvent.press(screen.getByText('Receipt'));
  fireEvent.press(screen.getByLabelText('Choose photo'));

  await screen.findByLabelText('Assign to everyone');
  fireEvent.press(screen.getByLabelText('Assign to everyone'));

  fireEvent.press(screen.getByLabelText('Add split to Splitwise'));

  await waitFor(() => expect(mockEnqueueOp).toHaveBeenCalledTimes(1));
  expect(lastEnqueuedPayload()).toEqual(
    expect.objectContaining({ amount: 39, friendShares: { '2': 19.5 } })
  );
});

test('reconciliation auto-enables and charges the receipt total when it exceeds the transaction amount', async () => {
  mockScanReceipt.mockResolvedValue({ status: 'ok', receipt: scannedReceipt });
  // Transaction ($20) is charged less than the receipt totals to ($39), so the
  // itemized total exceeds the bank charge and the auto-toggle should fire.
  render(
    <FriendPickerSheet
      transaction={{ ...tx, id: 'txR6', amount: 20, status: 'new' }}
      openToken={1}
      onSuccess={jest.fn()}
    />
  );
  fireEvent.press(screen.getByLabelText('Sam'));
  fireEvent.press(screen.getByText('Receipt'));
  fireEvent.press(screen.getByLabelText('Choose photo'));

  // The reconciliation total only counts *assigned* items (see
  // computeReceiptShares in lib/receipt.ts, which skips unassigned items
  // before accumulating itemsTotalCents) - so the item must be assigned
  // before the itemized total can exceed the charged amount and trip the
  // auto-toggle.
  await screen.findByLabelText('Assign to everyone');
  fireEvent.press(screen.getByLabelText('Assign to everyone'));

  await waitFor(() =>
    expect(
      screen.getByLabelText('Charge the receipt total instead of the bank amount').props.accessibilityState
        .checked
    ).toBe(true)
  );

  fireEvent.press(screen.getByLabelText('Add split to Splitwise'));

  await waitFor(() => expect(mockEnqueueOp).toHaveBeenCalledTimes(1));
  expect(lastEnqueuedPayload()).toEqual(expect.objectContaining({ amount: 39 }));
});

// --- Groups in the friend picker (Task 2) -----------------------------------
//
// `useGroupStore` is driven directly (via `.setState`), same as the vacation
// screens' own tests, rather than mocked as a bare jest.fn() — it's the real
// store. The friend fixture here is widened to include Alice/Bob (Roommates'
// members) so picking the group has real, selectable friend rows to tick.
//
// `getGroups` is made to reject for every test in this block: the store's
// load effect fires on every mount, and a resolved value would race the
// fixture set via `useGroupStore.setState()` just before render — whichever
// wins depends on microtask timing. Rejecting sends the store down its
// catch path, which (like the cache-miss path) never touches `groups`, so
// the fixture set below is the only thing that ever populates it.
describe('groups in the friend picker', () => {
  const roommates: SplitwiseGroup = {
    id: 'g1',
    name: 'Roommates',
    member_ids: ['f1', 'f2'],
    member_names: ['Alice', 'Bob'],
  };

  function renderPicker(
    props: { mode?: 'create' | 'edit'; editDecision?: SplitDecision | null; groupId?: string } = {}
  ) {
    return render(
      <FriendPickerSheet
        transaction={{ ...tx, status: 'new' }}
        openToken={1}
        onSuccess={jest.fn()}
        {...props}
      />
    );
  }

  beforeEach(() => {
    (useFriendStore as jest.Mock).mockReturnValue({
      friends: [
        { id: '2', display_name: 'Sam', avatar_url: null },
        { id: 'f1', display_name: 'Alice', avatar_url: null },
        { id: 'f2', display_name: 'Bob', avatar_url: null },
      ],
      isLoading: false,
    });
    mockGetGroups.mockRejectedValue(new Error('network unavailable in tests'));
    useGroupStore.setState({ groups: [roommates], isLoading: false, isStale: false });
  });

  test('groups are not loaded until the Groups tab is opened', async () => {
    renderPicker();
    // Flush any pending microtasks from mount without ever pressing Groups.
    await Promise.resolve();
    expect(mockGetGroups).not.toHaveBeenCalled();
  });

  test('switching to the Groups tab triggers the load; switching back and forth does not refetch', async () => {
    const { getByText } = renderPicker();
    expect(mockGetGroups).not.toHaveBeenCalled();

    fireEvent.press(getByText('Groups'));
    await waitFor(() => expect(mockGetGroups).toHaveBeenCalledTimes(1));

    fireEvent.press(getByText('Friends'));
    fireEvent.press(getByText('Groups'));
    expect(mockGetGroups).toHaveBeenCalledTimes(1);
  });

  test('the Groups tab lists the user groups', async () => {
    const { getByText } = renderPicker();

    fireEvent.press(getByText('Groups'));

    expect(getByText('Roommates')).toBeTruthy();
  });

  test('picking a group selects its members and returns to Friends', async () => {
    const { getByText, getByLabelText } = renderPicker();

    fireEvent.press(getByText('Groups'));
    fireEvent.press(getByText('Roommates'));

    // Back on the Friends tab, with both members ticked.
    await waitFor(() => expect(getByLabelText('Alice').props.accessibilityState.checked).toBe(true));
    expect(getByLabelText('Bob').props.accessibilityState.checked).toBe(true);
  });

  // Modeled on the top-level 're-presenting (openToken change) re-runs the
  // pre-fill' test. `friendTab` and `pickedGroup` reset in the render-phase
  // `openToken` block (see the long comment above it in the component) —
  // this is the one thing exercising that reset for the groups feature, so a
  // future "cleanup" converting that block to a useEffect (which the comment
  // explicitly warns against) would go uncaught without it.
  test('reopening the picker (openToken change) resets the tab and clears the picked group chip', async () => {
    const { getByText, getByLabelText, queryByLabelText, queryByText, rerender } = render(
      <FriendPickerSheet transaction={{ ...tx, status: 'new' }} openToken={1} onSuccess={jest.fn()} />
    );

    fireEvent.press(getByText('Groups'));
    fireEvent.press(getByText('Roommates'));
    await waitFor(() => getByLabelText('Remove group Roommates'));

    rerender(
      <FriendPickerSheet transaction={{ ...tx, status: 'new' }} openToken={2} onSuccess={jest.fn()} />
    );

    // The chip is gone...
    expect(queryByLabelText('Remove group Roommates')).toBeNull();
    // ...and the view is back on the Friends tab: friend rows render again
    // (a group row is an accessibilityRole="button" labeled by the group's
    // name, not a friend's), and the group's own name is no longer listed.
    expect(getByLabelText('Alice')).toBeTruthy();
    expect(queryByText('Roommates')).toBeNull();
  });

  test('a picked group shows a removable chip', async () => {
    const { getByText, getByLabelText } = renderPicker();

    fireEvent.press(getByText('Groups'));
    fireEvent.press(getByText('Roommates'));

    expect(await waitFor(() => getByLabelText('Remove group Roommates'))).toBeTruthy();
  });

  test('the created expense carries the picked group id', async () => {
    const { getByText, getByLabelText } = renderPicker();

    fireEvent.press(getByText('Groups'));
    fireEvent.press(getByText('Roommates'));
    await waitFor(() => getByLabelText('Remove group Roommates'));
    fireEvent.press(getByLabelText('Add split to Splitwise'));

    await waitFor(() => expect(mockEnqueueOp).toHaveBeenCalled());
    expect(lastEnqueuedPayload()).toEqual(expect.objectContaining({ groupId: 'g1' }));
  });

  test('clearing the chip drops the group but keeps the selection', async () => {
    const { getByText, getByLabelText } = renderPicker();

    fireEvent.press(getByText('Groups'));
    fireEvent.press(getByText('Roommates'));
    await waitFor(() => getByLabelText('Remove group Roommates'));
    fireEvent.press(getByLabelText('Remove group Roommates'));

    expect(getByLabelText('Alice').props.accessibilityState.checked).toBe(true);
    fireEvent.press(getByLabelText('Add split to Splitwise'));
    await waitFor(() => expect(mockEnqueueOp).toHaveBeenCalled());
    expect(lastEnqueuedPayload().groupId).toBeUndefined();
  });

  test('a picked group overrides the vacation group passed in as a prop', async () => {
    const { getByText, getByLabelText } = renderPicker({ groupId: 'gVacation' });

    fireEvent.press(getByText('Groups'));
    fireEvent.press(getByText('Roommates'));
    await waitFor(() => getByLabelText('Remove group Roommates'));
    fireEvent.press(getByLabelText('Add split to Splitwise'));

    await waitFor(() => expect(mockEnqueueOp).toHaveBeenCalled());
    expect(lastEnqueuedPayload()).toEqual(expect.objectContaining({ groupId: 'g1' }));
  });

  test('with no group picked the vacation group is still used', async () => {
    const { getByLabelText } = renderPicker({ groupId: 'gVacation' });

    fireEvent.press(getByLabelText('Alice'));
    fireEvent.press(getByLabelText('Add split to Splitwise'));

    await waitFor(() => expect(mockEnqueueOp).toHaveBeenCalled());
    expect(lastEnqueuedPayload()).toEqual(expect.objectContaining({ groupId: 'gVacation' }));
  });

  test('edit mode seeds the chip from the expense own group', async () => {
    mockGetExpense.mockResolvedValue({ shares: { '2': 10 }, groupId: 'g1' });
    const { getByLabelText } = renderPicker({ mode: 'edit', editDecision: decision });

    expect(await waitFor(() => getByLabelText('Remove group Roommates'))).toBeTruthy();
  });

  test('saving an untouched edit preserves the expense group', async () => {
    // The regression test for the Task 1 bug: the edit path rebuilds the
    // whole body, so a dropped group silently moves the expense out of it.
    mockGetExpense.mockResolvedValue({ shares: { '2': 10 }, groupId: 'g1' });
    const { getByLabelText } = renderPicker({ mode: 'edit', editDecision: decision });

    await waitFor(() => getByLabelText('Remove group Roommates'));
    fireEvent.press(getByLabelText('Add split to Splitwise'));

    await waitFor(() => expect(mockUpdateExpense).toHaveBeenCalled());
    expect(mockUpdateExpense.mock.calls[0][1].groupId).toBe('g1');
  });

  test('the group list is filtered by the search box', async () => {
    useGroupStore.setState({
      groups: [roommates, { id: 'g2', name: 'Japan 2026', member_ids: [], member_names: [] }],
    });
    const { getByText, getByLabelText, queryByText } = renderPicker();

    fireEvent.press(getByText('Groups'));
    fireEvent.changeText(getByLabelText('Search friends'), 'japan');

    expect(getByText('Japan 2026')).toBeTruthy();
    expect(queryByText('Roommates')).toBeNull();
  });

  test('the toggle is absent in custom and receipt modes', async () => {
    const { getByLabelText, getByText, queryByText } = renderPicker();

    fireEvent.press(getByLabelText('Alice'));
    fireEvent.press(getByText('Custom'));

    expect(queryByText('Groups')).toBeNull();
  });

  // Splitwise groups can contain people the user has no friendship with —
  // `member_ids` isn't guaranteed to be a subset of the friends list. Every
  // other fixture group here maps 1:1 onto fixture friends, so this group
  // deliberately includes an id ('stranger1') absent from the friends fixture
  // to prove pickGroup's `friendIds.has(id)` filter actually runs, rather
  // than everything passing incidentally because nothing exercises it.
  const familyWithAStranger: SplitwiseGroup = {
    id: 'g4',
    name: 'Family',
    member_ids: ['f1', 'stranger1'],
    member_names: ['Alice', 'Not A Friend'],
  };

  test('a group with a non-friend member selects only the real friends', async () => {
    useGroupStore.setState({ groups: [roommates, familyWithAStranger] });
    const { getByText, getByLabelText, queryByLabelText } = renderPicker();

    fireEvent.press(getByText('Groups'));
    fireEvent.press(getByText('Family'));

    await waitFor(() => expect(getByLabelText('Alice').props.accessibilityState.checked).toBe(true));
    // The stranger isn't a friend, so it never gets a row to check in the
    // first place — this alone would hold even if `pickGroup` selected the
    // stranger's id unfiltered, since only real friends ever get rendered.
    expect(queryByLabelText('Not A Friend')).toBeNull();

    // The equal-split preview divides by `selected.size` directly (not by the
    // count of real friend rows), so a stray non-friend id left in `selected`
    // would silently inflate the head count and shrink everyone's share. tx
    // total is $20; with only Alice actually selected that's $20 / 2 people =
    // $10.00 each. An unfiltered pick (2 ids) would instead show $6.67 among
    // 3 people — this is the assertion that would actually catch a dropped
    // filter, unlike the checkbox/row assertions above.
    expect(getByText('$10.00 each · 2 people')).toBeTruthy();

    fireEvent.press(getByLabelText('Add split to Splitwise'));

    await waitFor(() => expect(mockEnqueueOp).toHaveBeenCalled());
    const payload = lastEnqueuedPayload();
    expect(payload.friendIds).toEqual(['f1']);
    expect(payload.friendIds).not.toContain('stranger1');
  });
});


// --- Shares split mode -----------------------------------------------------
//
// Two friends (Alice, Bob) alongside Sam's usual single-friend fixture, so
// weighted splits across three-plus participants can be exercised. Tests
// that only need one friend just leave Bob unselected, matching how the
// existing suite leaves Sam unselected in single-friend tests elsewhere.
describe('shares split mode', () => {
  beforeEach(() => {
    (useFriendStore as jest.Mock).mockReturnValue({
      friends: [
        { id: 'f1', display_name: 'Alice', avatar_url: null },
        { id: 'f2', display_name: 'Bob', avatar_url: null },
      ],
      isLoading: false,
    });
  });

  test('the Shares segment appears once friends are selected', () => {
    render(<FriendPickerSheet transaction={{ ...tx, status: 'new' }} openToken={1} onSuccess={jest.fn()} />);
    expect(screen.queryByText('Shares')).toBeNull();

    fireEvent.press(screen.getByLabelText('Alice'));
    expect(screen.getByText('Shares')).toBeTruthy();
  });

  test('Receipt is still hidden for a combined split, Shares is not', () => {
    const members: Transaction[] = [
      { ...tx, id: 'p1', amount: 60 },
      { ...tx, id: 'p2', amount: 40 },
    ];
    render(
      <FriendPickerSheet transaction={null} combineTransactions={members} openToken={1} onSuccess={jest.fn()} />
    );
    fireEvent.press(screen.getByLabelText('Alice'));

    expect(screen.getByText('Shares')).toBeTruthy();
    expect(screen.queryByText('Receipt')).toBeNull();
  });

  test('switching to Shares seeds every participant at one share', () => {
    render(
      <FriendPickerSheet transaction={{ ...tx, amount: 90, status: 'new' }} openToken={1} onSuccess={jest.fn()} />
    );
    fireEvent.press(screen.getByLabelText('Alice'));
    fireEvent.press(screen.getByLabelText('Bob'));
    fireEvent.press(screen.getByText('Shares'));

    // Three people, one share each, $90 -> $30.00 each.
    expect(screen.getByText('$30.00')).toBeTruthy();
    expect(screen.getByLabelText("Alice's share count").props.value).toBe('1');
  });

  test('increasing a share count moves the money', async () => {
    render(
      <FriendPickerSheet transaction={{ ...tx, amount: 100, status: 'new' }} openToken={1} onSuccess={jest.fn()} />
    );
    fireEvent.press(screen.getByLabelText('Alice'));
    fireEvent.press(screen.getByText('Shares'));
    // Owner 1, Alice 1 -> bump Alice to 4: $100 across 1:4 -> $20 / $80.
    fireEvent.press(screen.getByLabelText("Increase Alice's share count"));
    fireEvent.press(screen.getByLabelText("Increase Alice's share count"));
    fireEvent.press(screen.getByLabelText("Increase Alice's share count"));

    expect(await screen.findByText(/\$80\.00/)).toBeTruthy();
  });

  test('the submitted friendShares match the computed split', async () => {
    render(
      <FriendPickerSheet transaction={{ ...tx, amount: 100, status: 'new' }} openToken={1} onSuccess={jest.fn()} />
    );
    fireEvent.press(screen.getByLabelText('Alice'));
    fireEvent.press(screen.getByLabelText('Bob'));
    fireEvent.press(screen.getByText('Shares'));
    // Owner 4, Alice 1, Bob 5 - bump the owner to 4 and Bob to 5.
    fireEvent.press(screen.getByLabelText('Increase your share count'));
    fireEvent.press(screen.getByLabelText('Increase your share count'));
    fireEvent.press(screen.getByLabelText('Increase your share count'));
    for (let i = 0; i < 4; i++) fireEvent.press(screen.getByLabelText("Increase Bob's share count"));

    fireEvent.press(screen.getByLabelText('Add split to Splitwise'));

    await waitFor(() => expect(mockEnqueueOp).toHaveBeenCalled());
    expect(lastEnqueuedPayload()).toEqual(expect.objectContaining({ friendShares: { f1: 10, f2: 50 } }));
  });

  test('a zero share count owes nothing', async () => {
    render(
      <FriendPickerSheet transaction={{ ...tx, amount: 100, status: 'new' }} openToken={1} onSuccess={jest.fn()} />
    );
    fireEvent.press(screen.getByLabelText('Alice'));
    fireEvent.press(screen.getByText('Shares'));
    fireEvent.press(screen.getByLabelText("Decrease Alice's share count")); // 1 -> 0

    fireEvent.press(screen.getByLabelText('Add split to Splitwise'));

    await waitFor(() => expect(mockEnqueueOp).toHaveBeenCalled());
    expect(lastEnqueuedPayload()).toEqual(expect.objectContaining({ friendShares: { f1: 0 } }));
  });

  test('a share count cannot go below zero', () => {
    render(<FriendPickerSheet transaction={{ ...tx, status: 'new' }} openToken={1} onSuccess={jest.fn()} />);
    fireEvent.press(screen.getByLabelText('Alice'));
    fireEvent.press(screen.getByText('Shares'));
    fireEvent.press(screen.getByLabelText("Decrease Alice's share count"));
    fireEvent.press(screen.getByLabelText("Decrease Alice's share count"));

    expect(screen.getByLabelText("Alice's share count").props.value).toBe('0');
  });

  test('the CTA is blocked while every share is zero', () => {
    render(<FriendPickerSheet transaction={{ ...tx, status: 'new' }} openToken={1} onSuccess={jest.fn()} />);
    fireEvent.press(screen.getByLabelText('Alice'));
    fireEvent.press(screen.getByText('Shares'));
    fireEvent.press(screen.getByLabelText('Decrease your share count'));
    fireEvent.press(screen.getByLabelText("Decrease Alice's share count"));

    expect(screen.getByLabelText('Add split to Splitwise').props.accessibilityState.disabled).toBe(true);
  });

  test('re-entering Shares mode always reseeds every participant at one share, never the prior count', async () => {
    const { rerender } = render(
      <FriendPickerSheet transaction={{ ...tx, amount: 100, status: 'new' }} openToken={1} onSuccess={jest.fn()} />
    );
    fireEvent.press(screen.getByLabelText('Alice'));
    fireEvent.press(screen.getByText('Shares'));
    // Owner 1, Alice 1 -> bump Alice to 4: $100 across 1:4 -> $20 / $80.
    fireEvent.press(screen.getByLabelText("Increase Alice's share count"));
    fireEvent.press(screen.getByLabelText("Increase Alice's share count"));
    fireEvent.press(screen.getByLabelText("Increase Alice's share count"));
    expect(await screen.findByText(/\$80\.00/)).toBeTruthy();

    // Leave Shares mode and come straight back to it, in the same sheet
    // session. This re-runs switchToShares while Alice's raised count is
    // still sitting in shareCounts state -- it must reseed her back to one
    // share (a fresh 1:1 split -> $50/$50) rather than carrying the old
    // count forward. This is the guarantee that would break if switchToShares
    // were ever changed to merge in the previous shareCounts instead of
    // rebuilding the map from scratch.
    fireEvent.press(screen.getByText('Equal'));
    fireEvent.press(screen.getByText('Shares'));
    expect(screen.getByLabelText("Alice's share count").props.value).toBe('1');
    expect(await screen.findAllByText(/\$50\.00/)).toHaveLength(2);

    // The same guarantee is what a user actually relies on across sheet
    // sessions: closing this sheet and opening a new one to split a
    // different charge must not inherit Alice's raised count either.
    fireEvent.press(screen.getByLabelText("Increase Alice's share count"));
    fireEvent.press(screen.getByLabelText("Increase Alice's share count"));
    fireEvent.press(screen.getByLabelText("Increase Alice's share count"));
    expect(await screen.findByText(/\$80\.00/)).toBeTruthy();

    rerender(
      <FriendPickerSheet transaction={{ ...tx, amount: 100, status: 'new' }} openToken={2} onSuccess={jest.fn()} />
    );
    fireEvent.press(screen.getByLabelText('Alice'));
    fireEvent.press(screen.getByText('Shares'));
    expect(screen.getByLabelText("Alice's share count").props.value).toBe('1');
    expect(await screen.findAllByText(/\$50\.00/)).toHaveLength(2);
  });
});

describe('footer clearance', () => {
  // Regression: the list used to reserve a hardcoded paddingBottom (90) that
  // didn't account for the safe-area inset the pinned footer is lifted by, so
  // the last friend rows sat under the CTA. The reserved room must track the
  // footer's real measured height plus that inset.
  test('reserves the measured footer height plus the safe-area inset in the list padding', () => {
    mockInsets = { top: 0, bottom: 34, left: 0, right: 0 };
    render(<FriendPickerSheet transaction={{ ...tx, status: 'new' }} openToken={1} onSuccess={jest.fn()} />);
    fireEvent(screen.getByTestId('picker-footer'), 'layout', {
      nativeEvent: { layout: { height: 84, width: 320, x: 0, y: 0 } },
    });
    const listStyle = StyleSheet.flatten(screen.getByTestId('picker-list').props.contentContainerStyle);
    expect(listStyle.paddingBottom).toBe(84 + 34 + Spacing.lg);
  });
});

// --- Rupee receipts on a dollar card ----------------------------------------
describe('rupee receipts', () => {
  const mockRate = fetchReferenceRate as jest.Mock;
  const mockUnsplit = db.getNewTransactions as jest.Mock;
  const dinner: Transaction = {
    ...tx, id: 'dinner', merchant_name: 'UDUPI GARDEN', amount: rupeeCharge, date: '2026-12-19', status: 'new',
  };
  const cta = () => screen.getByLabelText('Add split to Splitwise');
  const ctaDisabled = () => cta().props.accessibilityState.disabled;
  const CONFIRM = 'This receipt belongs to this charge';

  beforeEach(() => {
    mockRate.mockResolvedValue(rupeeReference);
    mockUnsplit.mockResolvedValue([dinner]);
    mockScanReceipt.mockResolvedValue({ status: 'ok', receipt: rupeeReceipt });
  });

  async function scan(charge: Transaction = dinner, onSuccess = jest.fn()) {
    render(<FriendPickerSheet transaction={charge} openToken={1} onSuccess={onSuccess} />);
    fireEvent.press(screen.getByLabelText('Sam'));
    fireEvent.press(screen.getByText('Receipt'));
    fireEvent.press(screen.getByLabelText('Choose photo'));
    const everyone = await screen.findAllByLabelText('Assign to everyone');
    everyone.forEach((chip) => fireEvent.press(chip));
    // Sam alone had the biryani: untick You.
    fireEvent.press(screen.getAllByLabelText('You')[3]);
    return onSuccess;
  }

  test('queues the expense in rupees and keeps the dollar charge on the split', async () => {
    const onSuccess = await scan();
    await waitFor(() => expect(ctaDisabled()).toBe(false));
    expect(screen.queryByLabelText(CONFIRM)).toBeNull();
    fireEvent.press(cta());

    await waitFor(() => expect(mockEnqueueOp).toHaveBeenCalledTimes(1));
    expect(lastEnqueuedPayload()).toEqual(expect.objectContaining({
      amount: 1663, currency: 'INR', friendShares: { '2': 1031.92 },
    }));
    expect(mockCommitCombined.mock.calls[0][0]).toEqual([expect.objectContaining({
      transaction_id: 'dinner',
      amount_each: 6.99,               // my share in dollars, for spending totals
      receipt_currency: 'INR', receipt_total: 1663, receipt_share: 631.08,
      charged_amount: 18.42, fx_rate: 1842 / 166300,
      reference_fx_rate: 0.010833, reference_fx_date: '2026-12-18',
    })]);
    expect(onSuccess).toHaveBeenCalledWith(6.99, '₹1,031.92');
  });

  test('shows rupees first, with the charge, the rate and dollar shares beneath', async () => {
    await scan();
    expect(await screen.findByText('$18.42 charged to your card')).toBeTruthy();
    expect(screen.getByText('₹1,663.00')).toBeTruthy();
    expect(await screen.findByText('Card rate ₹90.28 = $1 · Market ₹92.31 = $1')).toBeTruthy();
    expect(screen.getByText('₹1,031.92')).toBeTruthy();
    expect(screen.getByText('$11.43')).toBeTruthy();
    expect(screen.getByText('₹631.08')).toBeTruthy();
    expect(screen.getByText('$6.99')).toBeTruthy();
  });

  test('a charge more than 6% off must be confirmed by hand', async () => {
    mockUnsplit.mockResolvedValue([dinner]);
    await scan({ ...dinner, id: 'other', merchant_name: 'Taxi', amount: 25 });

    await screen.findByLabelText(CONFIRM);
    expect(screen.getByText(/39% more than this receipt converts to.*UDUPI GARDEN \(\$18\.42, Dec 19\) is a closer match/)).toBeTruthy();
    expect(ctaDisabled()).toBe(true);
    fireEvent.press(screen.getByLabelText(CONFIRM));
    expect(ctaDisabled()).toBe(false);

    // Changing the receipt makes it a different pairing, so it asks again.
    fireEvent.changeText(screen.getByLabelText('Tax'), '500');
    fireEvent(screen.getByLabelText('Tax'), 'blur');
    await waitFor(() => expect(ctaDisabled()).toBe(true));
  });

  test('a second charge that fits as well must be confirmed', async () => {
    mockUnsplit.mockResolvedValue([dinner, { ...dinner, id: 'twin', merchant_name: 'Cafe', amount: 18.1 }]);
    await scan();
    expect(await screen.findByText(/Another charge fits this receipt too: Cafe/)).toBeTruthy();
    expect(ctaDisabled()).toBe(true);
  });

  test('with no exchange rate it falls back to confirming by hand', async () => {
    mockRate.mockResolvedValue(null);
    await scan();
    expect(await screen.findByText(/Couldn't get an exchange rate/)).toBeTruthy();
    fireEvent.press(screen.getByLabelText(CONFIRM));
    fireEvent.press(cta());
    await waitFor(() => expect(mockCommitCombined).toHaveBeenCalled());
    expect(mockCommitCombined.mock.calls[0][0][0]).toMatchObject({
      receipt_currency: 'INR', reference_fx_rate: null, reference_fx_date: null,
    });
  });

  test('a misread currency can be corrected, which returns to the dollar flow', async () => {
    await scan();
    fireEvent.press(screen.getByLabelText('Receipt in USD'));
    expect(screen.queryByText(/charged to your card/)).toBeNull();
    expect(screen.getByText('$18.42')).toBeTruthy();
  });

  test('a dollar receipt never asks for a rate and stores no receipt fields', async () => {
    mockScanReceipt.mockResolvedValue({ status: 'ok', receipt: scannedReceipt });
    render(<FriendPickerSheet transaction={{ ...dinner, amount: 39 }} openToken={1} onSuccess={jest.fn()} />);
    fireEvent.press(screen.getByLabelText('Sam'));
    fireEvent.press(screen.getByText('Receipt'));
    fireEvent.press(screen.getByLabelText('Choose photo'));
    fireEvent.press(await screen.findByLabelText('Assign to everyone'));
    fireEvent.press(cta());
    await waitFor(() => expect(mockCommitCombined).toHaveBeenCalled());
    expect(mockRate).not.toHaveBeenCalled();
    expect(mockCommitCombined.mock.calls[0][0][0]).not.toHaveProperty('receipt_currency');
    expect(lastEnqueuedPayload()).toMatchObject({ amount: 39, currency: 'USD' });
  });

  test('editing a rupee split keeps it in rupees', async () => {
    mockGetExpense.mockResolvedValue({ shares: { '1': 631.08, '2': 1031.92 }, groupId: null });
    mockUpdateExpense.mockResolvedValue({ amount_each: 631.08 });
    render(
      <FriendPickerSheet
        transaction={dinner}
        mode="edit"
        editDecision={{
          ...decision, transaction_id: 'dinner', amount_each: 6.99,
          receipt_currency: 'INR', receipt_total: 1663, receipt_share: 631.08, charged_amount: 18.42,
          fx_rate: 1842 / 166300, reference_fx_rate: 0.010833, reference_fx_date: '2026-12-18',
        }}
        openToken={1}
        onSuccess={jest.fn()}
      />
    );
    expect(await screen.findByText('₹1,663.00')).toBeTruthy();
    expect(screen.queryByLabelText(CONFIRM)).toBeNull();
    fireEvent.press(cta());
    await waitFor(() => expect(mockUpdateExpense).toHaveBeenCalledWith('exp1', expect.objectContaining({
      amount: 1663, currency: 'INR',
    })));
    expect(mockRate).not.toHaveBeenCalled();
    await waitFor(() => expect(mockUpsert).toHaveBeenCalledWith(expect.objectContaining({
      receipt_currency: 'INR', receipt_total: 1663, charged_amount: 18.42, reference_fx_rate: 0.010833,
    })));
  });
});

// --- Splitting an item by count ---------------------------------------------
describe('splitting a receipt item by count', () => {
  const apples = {
    merchant: 'Market', items: [{ name: 'Apples', quantity: 10, price_cents: 2000 }],
    subtotal_cents: 2000, tax_cents: 200, tip_cents: 0, total_cents: 2200,
  };
  const ctaDisabled = () =>
    screen.getByLabelText('Add split to Splitwise').props.accessibilityState.disabled;
  const setUnits = (who: string, n: number) =>
    fireEvent.changeText(screen.getByLabelText(`units for ${who}`), String(n));

  beforeEach(() => {
    (useFriendStore as jest.Mock).mockReturnValue({
      friends: [
        { id: '2', display_name: 'Sam', avatar_url: null },
        { id: '3', display_name: 'Zoe', avatar_url: null },
      ],
      isLoading: false,
    });
    mockScanReceipt.mockResolvedValue({ status: 'ok', receipt: apples });
    (fetchReferenceRate as jest.Mock).mockResolvedValue({ rate: 0.01, date: '2026-06-10' });
    (db.getNewTransactions as jest.Mock).mockResolvedValue([]);
  });

  async function openByCount(amount = 22) {
    render(<FriendPickerSheet transaction={{ ...tx, id: 'txU', amount, status: 'new' }} openToken={1} onSuccess={jest.fn()} />);
    fireEvent.press(screen.getByLabelText('Sam'));
    fireEvent.press(screen.getByLabelText('Zoe'));
    fireEvent.press(screen.getByText('Receipt'));
    fireEvent.press(screen.getByLabelText('Choose photo'));
    fireEvent.press(await screen.findByLabelText('Split Apples by count'));
  }

  test('5 / 3 / 2 is blocked until it adds up, then queued with tax by subtotal', async () => {
    await openByCount();
    expect(screen.getByText('10 of 10 left to assign')).toBeTruthy();
    setUnits('You', 5);
    setUnits('Sam', 3);
    expect(screen.getByText('2 of 10 left to assign')).toBeTruthy();
    expect(ctaDisabled()).toBe(true);

    setUnits('Zoe', 1);
    fireEvent.press(screen.getByLabelText('Increase units for Zoe'));
    expect(screen.getByText('All 10 assigned')).toBeTruthy();
    expect(ctaDisabled()).toBe(false);

    fireEvent.press(screen.getByLabelText('Add split to Splitwise'));
    await waitFor(() => expect(mockEnqueueOp).toHaveBeenCalledTimes(1));
    expect(lastEnqueuedPayload()).toMatchObject({
      amount: 22, currency: 'USD', friendShares: { '2': 6.6, '3': 4.4 },
    });
    expect(mockCreateExpense).not.toHaveBeenCalled();
  });

  test('works on a rupee receipt and pushes INR', async () => {
    mockScanReceipt.mockResolvedValue({ status: 'ok', receipt: { ...apples, currency: 'INR' } });
    await openByCount(0.22);
    setUnits('You', 5);
    setUnits('Sam', 3);
    setUnits('Zoe', 2);
    expect(screen.getByText('Quantity · ₹2.00 each')).toBeTruthy();
    await waitFor(() => expect(ctaDisabled()).toBe(false));
    fireEvent.press(screen.getByLabelText('Add split to Splitwise'));
    await waitFor(() => expect(mockEnqueueOp).toHaveBeenCalledTimes(1));
    expect(lastEnqueuedPayload()).toMatchObject({
      amount: 22, currency: 'INR', friendShares: { '2': 6.6, '3': 4.4 },
    });
  });

  test('assigning too many is blocked, as is lowering the quantity below the counts', async () => {
    await openByCount();
    setUnits('You', 12);
    expect(screen.getByText('2 more than 10 assigned')).toBeTruthy();
    expect(ctaDisabled()).toBe(true);
    setUnits('You', 10);
    expect(ctaDisabled()).toBe(false);
    fireEvent.press(screen.getByLabelText('Decrease quantity'));
    expect(screen.getByText('1 more than 9 assigned')).toBeTruthy();
    expect(ctaDisabled()).toBe(true);
  });

  test('removing a friend returns their units', async () => {
    await openByCount();
    setUnits('You', 5);
    setUnits('Zoe', 5);
    fireEvent.press(screen.getByText('Equal'));
    fireEvent.press(screen.getByLabelText('Zoe'));
    fireEvent.press(screen.getByText('Receipt'));
    expect(await screen.findByText('5 of 10 left to assign')).toBeTruthy();
    expect(ctaDisabled()).toBe(true);
  });

  test('switching back to equal restores the chips', async () => {
    await openByCount();
    fireEvent.press(screen.getByLabelText('Split Apples equally'));
    fireEvent.press(screen.getByLabelText('Assign to everyone'));
    expect(screen.getByText('3 sharing · $6.67 ea')).toBeTruthy();
    fireEvent.press(screen.getByLabelText('Split Apples by count'));
    fireEvent.press(screen.getByLabelText('Split Apples equally'));
    expect(screen.getByText('3 sharing · $6.67 ea')).toBeTruthy();
    expect(ctaDisabled()).toBe(false);
  });
});

// --- Splitting in rupees without a receipt ----------------------------------
describe('rupee splits without a receipt', () => {
  const mockRate = fetchReferenceRate as jest.Mock;
  // ₹2,000 at 0.01 is exactly $20.
  const charge: Transaction = { ...tx, id: 'txM', status: 'new' };
  const CONFIRM = 'This rupee amount is right';
  const cta = () => screen.getByLabelText('Add split to Splitwise');
  const ctaDisabled = () => cta().props.accessibilityState.disabled;
  const typeTotal = (t: string) => fireEvent.changeText(screen.getByLabelText('Total in rupees'), t);

  beforeEach(() => {
    mockRate.mockResolvedValue({ rate: 0.01, date: '2026-06-10' });
    (db.getNewTransactions as jest.Mock).mockResolvedValue([]);
  });

  function open(onSuccess = jest.fn()) {
    render(<FriendPickerSheet transaction={charge} openToken={1} onSuccess={onSuccess} />);
    fireEvent.press(screen.getByLabelText('Sam'));
    fireEvent.press(screen.getByLabelText('Split in INR'));
    return onSuccess;
  }

  test('an equal split goes out in rupees and records the dollar charge', async () => {
    const onSuccess = open();
    typeTotal('2,000');
    await waitFor(() => expect(ctaDisabled()).toBe(false));
    expect(screen.getByText('₹2,000.00')).toBeTruthy();
    expect(screen.getByText('$20.00 charged to your card')).toBeTruthy();
    expect(screen.getByText('₹1,000.00 each · $10.00 · 2 people')).toBeTruthy();
    fireEvent.press(cta());

    await waitFor(() => expect(mockEnqueueOp).toHaveBeenCalledTimes(1));
    expect(lastEnqueuedPayload()).toMatchObject({ amount: 2000, currency: 'INR', friendIds: ['2'] });
    expect(mockCommitCombined.mock.calls[0][0]).toEqual([expect.objectContaining({
      amount_each: 10, receipt_currency: 'INR', receipt_total: 2000, receipt_share: 1000,
      charged_amount: 20, fx_rate: 0.01, reference_fx_rate: 0.01, reference_fx_date: '2026-06-10',
    })]);
    expect(onSuccess).toHaveBeenCalledWith(10, '₹1,000.00');
    expect(mockCreateExpense).not.toHaveBeenCalled();
  });

  test('the charge is converted at the rate for its day, ready to submit', async () => {
    mockRate.mockResolvedValue({ rate: 0.010833, date: '2026-06-09' });
    open();
    expect(ctaDisabled()).toBe(true);
    expect(screen.getByText('Converting…')).toBeTruthy();
    // $20 / 0.010833
    await waitFor(() => expect(screen.getByLabelText('Total in rupees').props.value).toBe('1,846.21'));
    expect(mockRate).toHaveBeenCalledWith('2026-06-10', 'INR', 'USD');
    expect(screen.getByText('Converted at ₹92.31 = $1 (Jun 9). Edit if you know the exact amount.')).toBeTruthy();
    expect(screen.queryByLabelText(CONFIRM)).toBeNull();
    fireEvent.press(cta());

    await waitFor(() => expect(mockEnqueueOp).toHaveBeenCalledTimes(1));
    expect(lastEnqueuedPayload()).toMatchObject({ amount: 1846.21, currency: 'INR' });
    expect(mockCommitCombined.mock.calls[0][0][0]).toMatchObject({
      amount_each: 10, receipt_total: 1846.21, charged_amount: 20, reference_fx_rate: 0.010833,
    });
  });

  test('a correction replaces the conversion and is kept', async () => {
    open();
    await waitFor(() => expect(screen.getByLabelText('Total in rupees').props.value).toBe('2,000.00'));
    typeTotal('1950');
    expect(screen.queryByText(/Converted at/)).toBeNull();
    expect(screen.getByText('₹1,950.00')).toBeTruthy();
    expect(screen.getByText('Card rate ₹97.50 = $1 · Market ₹100.00 = $1')).toBeTruthy();
    expect(ctaDisabled()).toBe(false);
  });

  test('something typed before the rate arrives is not overwritten', async () => {
    let arrive: (r: unknown) => void = () => {};
    mockRate.mockReturnValue(new Promise((resolve) => { arrive = resolve; }));
    open();
    typeTotal('1950');
    await act(async () => arrive({ rate: 0.01, date: '2026-06-10' }));
    expect(screen.getByText('₹1,950.00')).toBeTruthy();
  });

  test('a conversion that arrives late fills a field already focused, and custom amounts', async () => {
    let arrive: (r: unknown) => void = () => {};
    mockRate.mockReturnValue(new Promise((resolve) => { arrive = resolve; }));
    open();
    fireEvent.press(screen.getByText('Custom'));
    fireEvent(screen.getByLabelText('Total in rupees'), 'focus');
    await act(async () => arrive({ rate: 0.01, date: '2026-06-10' }));
    expect(screen.getByLabelText('Total in rupees').props.value).toBe('2,000.00');
    expect(screen.getByLabelText("Sam's share amount").props.value).toBe('1000.00');
  });

  test('switching to dollars and back converts again', async () => {
    open();
    typeTotal('1950');
    fireEvent.press(screen.getByLabelText('Split in USD'));
    fireEvent.press(screen.getByLabelText('Split in INR'));
    await waitFor(() => expect(screen.getByLabelText('Total in rupees').props.value).toBe('2,000.00'));
  });

  test('with no rate it asks for the total, and to confirm it', async () => {
    mockRate.mockResolvedValue(null);
    open();
    expect(await screen.findByText('No exchange rate available. Enter the rupee total.')).toBeTruthy();
    expect(ctaDisabled()).toBe(true);
    typeTotal('2000');
    expect(await screen.findByText(/Couldn't get an exchange rate to check this amount/)).toBeTruthy();
    expect(ctaDisabled()).toBe(true);
    fireEvent.press(screen.getByLabelText(CONFIRM));
    expect(ctaDisabled()).toBe(false);
  });

  test('cannot be submitted while the rupee total is cleared or invalid', async () => {
    open();
    expect(ctaDisabled()).toBe(true);
    expect(screen.queryByText(/each ·/)).toBeNull();
    typeTotal('abc');
    expect(ctaDisabled()).toBe(true);
    typeTotal('2000');
    await waitFor(() => expect(ctaDisabled()).toBe(false));
    typeTotal('');
    expect(ctaDisabled()).toBe(true);
  });

  test('custom amounts are in rupees, seeded from the total as it is typed', async () => {
    open();
    fireEvent.press(screen.getByText('Custom'));
    typeTotal('2');
    typeTotal('2000');
    const sams = screen.getByLabelText("Sam's share amount");
    expect(sams.props.value).toBe('1000.00');
    fireEvent(sams, 'focus');
    fireEvent.changeText(sams, '1,250.50');
    fireEvent(sams, 'blur');
    expect(screen.getByText('₹749.50 · $7.49')).toBeTruthy();

    await waitFor(() => expect(ctaDisabled()).toBe(false));
    fireEvent.press(cta());
    await waitFor(() => expect(mockEnqueueOp).toHaveBeenCalledTimes(1));
    expect(lastEnqueuedPayload()).toMatchObject({
      amount: 2000, currency: 'INR', friendShares: { '2': 1250.5 },
    });
  });

  test('shares divide the rupee total', async () => {
    open();
    typeTotal('2000');
    fireEvent.press(screen.getByText('Shares'));
    fireEvent.press(screen.getByLabelText("Increase Sam's share count"));
    await waitFor(() => expect(ctaDisabled()).toBe(false));
    fireEvent.press(cta());
    await waitFor(() => expect(mockEnqueueOp).toHaveBeenCalledTimes(1));
    expect(lastEnqueuedPayload()).toMatchObject({
      amount: 2000, currency: 'INR', friendShares: { '2': 1333.33 },
    });
  });

  test('a total far from the charge has to be confirmed', async () => {
    open();
    typeTotal('200');
    expect(await screen.findByText(/900% more than this amount converts to\. Check the total\./)).toBeTruthy();
    expect(ctaDisabled()).toBe(true);
    fireEvent.press(screen.getByLabelText(CONFIRM));
    expect(ctaDisabled()).toBe(false);
    typeTotal('201');
    expect(ctaDisabled()).toBe(true);
  });

  test('other similar charges do not matter without a receipt', async () => {
    (db.getNewTransactions as jest.Mock).mockResolvedValue([{ ...charge, id: 'twin' }]);
    open();
    typeTotal('2000');
    await waitFor(() => expect(ctaDisabled()).toBe(false));
    expect(screen.queryByLabelText(CONFIRM)).toBeNull();
  });

  test('switching back to dollars restores the ordinary split', async () => {
    open();
    typeTotal('2000');
    fireEvent.press(screen.getByText('Custom'));
    fireEvent.press(screen.getByLabelText('Split in USD'));
    expect(screen.getByLabelText("Sam's share amount").props.value).toBe('10.00');
    expect(screen.queryByLabelText('Total in rupees')).toBeNull();
    fireEvent.press(cta());
    await waitFor(() => expect(mockEnqueueOp).toHaveBeenCalledTimes(1));
    expect(lastEnqueuedPayload()).toMatchObject({ amount: 20, currency: 'USD', friendShares: { '2': 10 } });
    expect(mockCommitCombined.mock.calls[0][0][0]).not.toHaveProperty('receipt_currency');
  });

  test('is not offered for combined or non-dollar charges', () => {
    const { rerender } = render(
      <FriendPickerSheet transaction={null} combineTransactions={[charge, { ...charge, id: 'b' }]} openToken={1} onSuccess={jest.fn()} />
    );
    fireEvent.press(screen.getByLabelText('Sam'));
    expect(screen.queryByLabelText('Split in INR')).toBeNull();
    rerender(<FriendPickerSheet transaction={{ ...charge, currency: 'EUR' }} openToken={1} onSuccess={jest.fn()} />);
    expect(screen.queryByLabelText('Split in INR')).toBeNull();
  });

  describe('editing', () => {
    const rupeeDecision: SplitDecision = {
      ...decision, receipt_currency: 'INR', receipt_total: 2000, receipt_share: 1000, charged_amount: 20,
      fx_rate: 0.01, reference_fx_rate: 0.01, reference_fx_date: '2026-06-10',
    };
    const edit = async (d: SplitDecision, shares: Record<string, number>) => {
      mockGetExpense.mockResolvedValue({ shares, groupId: null });
      mockUpdateExpense.mockResolvedValue({ amount_each: 0 });
      render(<FriendPickerSheet transaction={tx} mode="edit" editDecision={d} openToken={1} onSuccess={jest.fn()} />);
      await waitFor(() => expect(mockGetExpense).toHaveBeenCalled());
    };

    test('the rupee total can be corrected, and is checked again', async () => {
      await edit(rupeeDecision, { '1': 1000, '2': 1000 });
      expect(screen.getByLabelText('Total in rupees').props.value).toBe('2,000.00');
      expect(mockRate).not.toHaveBeenCalled(); // the saved total, not a conversion
      typeTotal('2100');
      await waitFor(() => expect(ctaDisabled()).toBe(false));
      expect(mockRate).toHaveBeenCalled();
      fireEvent.press(cta());
      await waitFor(() => expect(mockUpdateExpense).toHaveBeenCalledWith('exp1', expect.objectContaining({
        amount: 2100, currency: 'INR',
      })));
      await waitFor(() => expect(mockUpsert).toHaveBeenCalledWith(expect.objectContaining({
        receipt_total: 2100, receipt_share: 1050, amount_each: 10,
      })));
    });

    test('a rupee split can be turned back into dollars, clearing its rupee fields', async () => {
      await edit(rupeeDecision, { '1': 1500, '2': 500 });
      fireEvent.press(screen.getByText('Custom'));
      fireEvent.press(screen.getByLabelText('Split in USD'));
      fireEvent.press(cta());
      await waitFor(() => expect(mockUpdateExpense).toHaveBeenCalledWith('exp1', expect.objectContaining({
        amount: 20, currency: 'USD', friendShares: { '2': 10 },
      })));
      await waitFor(() => expect(mockUpsert).toHaveBeenCalledWith(expect.objectContaining({
        receipt_currency: null, receipt_total: null, charged_amount: null,
      })));
    });

    test('a dollar split can be turned into rupees, converted', async () => {
      await edit(decision, { '1': 10, '2': 10 });
      fireEvent.press(screen.getByLabelText('Split in INR'));
      await waitFor(() => expect(ctaDisabled()).toBe(false));
      fireEvent.press(cta());
      await waitFor(() => expect(mockUpdateExpense).toHaveBeenCalledWith('exp1', expect.objectContaining({
        amount: 2000, currency: 'INR',
      })));
    });
  });
});
