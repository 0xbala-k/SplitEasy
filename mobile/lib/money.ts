// mobile/lib/money.ts
//
// Formatting and parsing of money in the currencies a split can be made in.
// Amounts are integer minor units (cents, paise); both have two decimals.

import { HistoryItem } from '@/lib/types';

/** The rupee sign for INR. Everything else keeps the app's existing "$". */
export function currencySymbol(currency: string): string {
  return currency === 'INR' ? '₹' : '$';
}

/** 12345600 → "1,23,456.00" (last three digits, then pairs). */
function indianGrouping(cents: number): string {
  const [whole, fraction] = (Math.abs(cents) / 100).toFixed(2).split('.');
  const head = whole.slice(0, -3);
  const tail = whole.slice(-3);
  const grouped = head ? `${head.replace(/\B(?=(\d{2})+(?!\d))/g, ',')},${tail}` : tail;
  return `${grouped}.${fraction}`;
}

/**
 * "₹1,23,456.00" for rupees, "$1234.56" for the rest of the app.
 *
 * Grouped by hand rather than with Intl: Hermes' en-IN support varies by
 * platform, and a wrongly grouped amount is easy to misread.
 */
export function formatMoney(cents: number, currency: string): string {
  if (currency !== 'INR') return `$${(cents / 100).toFixed(2)}`;
  return `${cents < 0 ? '-' : ''}₹${indianGrouping(cents)}`;
}

/**
 * A typed amount → a number, or NaN. Accepts Western (123,456.00) and Indian
 * (1,23,456.00) grouping, where a bare parseFloat would stop at the first
 * comma and read ₹1,234 as 1. A lone trailing ",50" is a decimal comma.
 */
export function parseAmount(text: string): number {
  const cleaned = text.replace(/[\s₹$]/g, '');
  if (/^\d+,\d{1,2}$/.test(cleaned)) return parseFloat(cleaned.replace(',', '.'));
  return parseFloat(cleaned.replace(/,/g, ''));
}

/**
 * Who a split is with and for how much: "Sam · $7.10 each", or
 * "You ₹617.00 ($7.10) · Sam" for a rupee receipt — amount first there, since
 * the line is longer and truncation should cost names rather than money.
 */
export function splitLine(item: Pick<HistoryItem, 'split' | 'receipt'>): string {
  const names = (item.split?.friend_names ?? []).join(', ');
  const mine = `$${(item.split?.amount_each ?? 0).toFixed(2)}`;
  if (!item.receipt) return `${names} · ${mine} each`;
  const share = formatMoney(Math.round(item.receipt.my_share * 100), item.receipt.currency);
  return `You ${share} (${mine}) · ${names}`;
}
