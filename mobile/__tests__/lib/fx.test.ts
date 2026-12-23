import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  fetchReferenceRate, impliedRate, isForeignReceipt, matchReceipt, receiptFieldsOf, toChargedCents,
} from '@/lib/fx';
import { computeReceiptShares, toFriendShares } from '@/lib/receipt';
import { buildExpenseBody } from '@/lib/splitwise';
import { rupeeReceipt, rupeeReference, rupeeCharge } from '@/__fixtures__/rupeeReceipt';

jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock')
);

const charge = (id: string, amount: number, date = '2026-12-18', currency = 'USD') =>
  ({ id, amount, date, currency });

describe('matchReceipt', () => {
  // ₹10,000 at 0.01 is exactly $100, so the 6% band is $94–$106.
  const receipt = { totalCents: 1000000, date: '2026-12-18' };
  const rate = { rate: 0.01, date: '2026-12-18' };

  test.each([94, 100, 106])('matches a $%d charge', (amount) => {
    expect(matchReceipt(receipt, [charge('a', amount)], rate)).toEqual({ status: 'matched', id: 'a' });
  });

  test.each([93.99, 106.01])('does not match a $%d charge', (amount) => {
    expect(matchReceipt(receipt, [charge('a', amount)], rate)).toEqual({ status: 'none' });
  });

  test('ignores charges outside the date window or in another currency', () => {
    expect(matchReceipt(receipt, [
      charge('late', 100, '2026-12-24'), charge('eur', 100, '2026-12-18', 'EUR'),
    ], rate)).toEqual({ status: 'none' });
    expect(matchReceipt(receipt, [charge('edge', 100, '2026-12-23')], rate).status).toBe('matched');
  });

  test('two plausible charges are ambiguous, not auto-matched', () => {
    expect(matchReceipt(receipt, [charge('a', 99), charge('b', 101)], rate))
      .toEqual({ status: 'ambiguous', ids: ['a', 'b'] });
  });

  test('without a reference rate nothing is matched automatically', () => {
    expect(matchReceipt(receipt, [charge('a', 100)], null)).toEqual({ status: 'unavailable' });
  });
});

describe('fetchReferenceRate', () => {
  const realFetch = global.fetch;
  const mockFetch = jest.fn();
  beforeEach(async () => {
    await AsyncStorage.clear();
    mockFetch.mockReset();
    global.fetch = mockFetch;
  });
  afterAll(() => { global.fetch = realFetch; });

  test('asks for the receipt date once, then serves it from the cache', async () => {
    mockFetch.mockResolvedValue({
      ok: true, json: async () => [{ date: '2025-01-03', base: 'INR', quote: 'USD', rate: 0.0117 }],
    });
    const first = await fetchReferenceRate('2025-01-04', 'INR', 'USD');
    const second = await fetchReferenceRate('2025-01-04', 'INR', 'USD');
    expect(first).toEqual({ rate: 0.0117, date: '2025-01-03' });
    expect(second).toEqual(first);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(mockFetch.mock.calls[0][0]).toContain('date=2025-01-04&base=INR&quotes=USD');
  });

  test.each([
    ['the network fails', () => mockFetch.mockRejectedValue(new Error('offline'))],
    ['the API errors', () => mockFetch.mockResolvedValue({ ok: false })],
    ['the body is not a rate', () => mockFetch.mockResolvedValue({ ok: true, json: async () => ({}) })],
    ['there is no rate', () => mockFetch.mockResolvedValue({ ok: true, json: async () => [] })],
  ])('resolves to null when %s, and does not cache it', async (_label, arrange) => {
    arrange();
    await expect(fetchReferenceRate('2025-01-04', 'INR', 'USD')).resolves.toBeNull();
    expect(await AsyncStorage.getAllKeys()).toEqual([]);
  });
});

test('only a rupee receipt on a dollar charge is split in its own currency', () => {
  expect(isForeignReceipt('INR', 'USD')).toBe(true);
  expect(isForeignReceipt('INR', 'INR')).toBe(false);
  expect(isForeignReceipt('USD', 'USD')).toBe(false);
});

test('receiptFieldsOf adds nothing to an ordinary split', () => {
  expect(receiptFieldsOf({ receipt_currency: null })).toEqual({});
  expect(receiptFieldsOf(undefined)).toEqual({});
});

describe('the restaurant bill', () => {
  const all = ['me', 'sam'];
  const split = (friendIds: string[], assign: (i: number) => string[]) =>
    computeReceiptShares({
      ownerId: 'me',
      friendIds,
      items: rupeeReceipt.items.map((it, i) => ({
        id: `i${i}`, name: it.name, priceCents: it.price_cents, assignees: assign(i),
      })),
      taxCents: rupeeReceipt.tax_cents,
      tipCents: rupeeReceipt.tip_cents,
      roundOffCents: rupeeReceipt.round_off_cents,
    });

  test('matches its card charge and gives the implied rate', () => {
    const result = matchReceipt(
      { totalCents: 166300, date: rupeeReceipt.date! },
      [charge('dinner', rupeeCharge, '2026-12-19'), charge('taxi', 6.1)],
      rupeeReference
    );
    expect(result).toEqual({ status: 'matched', id: 'dinner' });
    expect(impliedRate(1842, 166300)).toBeCloseTo(0.011076, 6);
  });

  test('splits to the paisa: Sam alone had the biryani', () => {
    const r = split(['sam'], (i) => (i === 3 ? ['sam'] : all));
    // me: 530.00 items + 29.15 GST + 72.00 service - 0.07 round-off
    expect(r.totalPerParticipantCents).toEqual({ me: 63108, sam: 103192 });
    expect(r.receiptTotalCents).toBe(166300);
  });

  test('three-way shares still sum exactly to the receipt total', () => {
    const everyone = ['me', 'sam', 'zoe'];
    const r = split(['sam', 'zoe'], () => everyone);
    expect(Object.values(r.totalPerParticipantCents).reduce((a, b) => a + b, 0)).toBe(166300);
  });

  test('a dollar equivalent is the rupee share at the implied rate', () => {
    expect(toChargedCents(103192, 166300, 1842)).toBe(1143);
    expect(toChargedCents(166300, 166300, 1842)).toBe(1842);
    expect(toChargedCents(100, 0, 1842)).toBe(0);
  });

  test('the Splitwise payload is in rupees and balances', () => {
    const r = split(['sam'], (i) => (i === 3 ? ['sam'] : all));
    const { body } = buildExpenseBody({
      amount: r.receiptTotalCents / 100, description: 'Udupi Garden', currency: 'INR',
      currentUserId: 'me', friendIds: ['sam'], friendShares: toFriendShares(r, 'me'), groupId: 'usd-group',
    });
    expect(body).toEqual({
      cost: '1663.00', description: 'Udupi Garden', currency_code: 'INR', group_id: 'usd-group',
      users__0__user_id: 'me', users__0__paid_share: '1663.00', users__0__owed_share: '631.08',
      users__1__user_id: 'sam', users__1__paid_share: '0.00', users__1__owed_share: '1031.92',
    });
  });
});

test('a dollar payload is exactly what it was before rupee receipts', () => {
  const { body } = buildExpenseBody({
    amount: 39, description: 'Cafe', currency: 'USD',
    currentUserId: '1', friendIds: ['2'], friendShares: { '2': 19.5 },
  });
  expect(body).toEqual({
    cost: '39.00', description: 'Cafe', currency_code: 'USD',
    users__0__user_id: '1', users__0__paid_share: '39.00', users__0__owed_share: '19.50',
    users__1__user_id: '2', users__1__paid_share: '0.00', users__1__owed_share: '19.50',
  });
});
