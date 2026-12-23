import { currencySymbol, formatMoney, parseAmount, splitLine } from '@/lib/money';

test.each([
  [12345600, '₹1,23,456.00'],
  [123456789, '₹12,34,567.89'],
  [100000, '₹1,000.00'],
  [99900, '₹999.00'],
  [5, '₹0.05'],
  [-20, '-₹0.20'],
])('formats %i paise as %s', (paise, expected) => {
  expect(formatMoney(paise, 'INR')).toBe(expected);
});

test('dollar amounts keep the format the app already used', () => {
  expect(formatMoney(123456, 'USD')).toBe('$1234.56');
  expect(currencySymbol('USD')).toBe('$');
});

test.each([
  ['1,23,456.00', 123456],
  ['123,456.00', 123456],
  ['₹1,234', 1234],
  ['12.50', 12.5],
  ['12,50', 12.5],
])('parses a typed %s', (typed, expected) => {
  expect(parseAmount(typed)).toBe(expected);
});

test('unparsable input is NaN, so fields revert', () => {
  expect(parseAmount('')).toBeNaN();
  expect(parseAmount('abc')).toBeNaN();
});

test('a row label leads with rupees only when the split was in rupees', () => {
  const split = { friend_names: ['Sam'], amount_each: 6.99 };
  expect(splitLine({ split })).toBe('Sam · $6.99 each');
  expect(splitLine({ split, receipt: { currency: 'INR', total: 1663, my_share: 631.08 } }))
    .toBe('You ₹631.08 ($6.99) · Sam');
});
