// mobile/lib/fx.ts
//
// Rupee receipts paid with a dollar card.
//
// The receipt is in INR and the bank charge in USD. Friends are billed the
// rupees on the receipt; the charge only supplies the *implied* rate (USD
// charged / INR total), which already contains the card's FX markup. A market
// *reference* rate is fetched for one purpose: judging whether this receipt
// and this charge belong together. It never changes what anyone owes.

import AsyncStorage from '@react-native-async-storage/async-storage';
import { parseLocalDate, todayLocal } from '@/lib/date';
import { SplitDecision } from '@/lib/types';

/** How far a charge may sit from the converted receipt total. */
export const FX_TOLERANCE = 0.06;
/** Days between receipt and charge; card charges can take a few to post. */
export const CHARGE_WINDOW_DAYS = 5;

/** True when a receipt must be split in its own currency, not the charge's. */
export function isForeignReceipt(receiptCurrency: string, chargeCurrency: string): boolean {
  return receiptCurrency === 'INR' && chargeCurrency === 'USD';
}

// --- Reference rate ---------------------------------------------------------

export interface ReferenceRate {
  /** Units of `to` per one unit of `from`. */
  rate: number;
  /** The day the rate was published; earlier than asked on a weekend. */
  date: string;
}

/** Resolves to null when no rate can be had. Never rejects. */
export type RateSource = (date: string, from: string, to: string) => Promise<ReferenceRate | null>;

// The .app host now redirects here without CORS headers, which breaks the PWA.
const FRANKFURTER = 'https://api.frankfurter.dev/v2/rates';
const TIMEOUT_MS = 6000;
const cacheKey = (date: string, from: string, to: string) => `fx:${from}:${to}:${date}`;

function isRate(v: unknown): v is ReferenceRate {
  const r = v as ReferenceRate | null;
  return !!r && Number.isFinite(r.rate) && r.rate > 0 && typeof r.date === 'string';
}

/** The ECB rate for a day, via Frankfurter, cached on the device per day. */
export const fetchReferenceRate: RateSource = async (date, from, to) => {
  const key = cacheKey(date, from, to);
  try {
    const cached = JSON.parse((await AsyncStorage.getItem(key)) ?? 'null');
    if (isRate(cached)) return cached;
  } catch {
    // An unreadable cache is just a miss.
  }

  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(
      `${FRANKFURTER}?date=${date}&base=${from}&quotes=${to}&providers=ECB`,
      { signal: abort.signal }
    );
    if (!res.ok) return null;
    const [row] = (await res.json()) as ReferenceRate[];
    const found = { rate: Number(row?.rate), date: row?.date };
    if (!isRate(found)) return null;
    // Today's rate may not be published yet, so only a past day is final.
    if (date < todayLocal()) await AsyncStorage.setItem(key, JSON.stringify(found)).catch(() => {});
    return found;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
};

// --- Matching ---------------------------------------------------------------

export interface ChargeCandidate {
  id: string;
  amount: number;
  currency: string;
  date: string;
}

export type MatchResult =
  | { status: 'matched'; id: string }
  | { status: 'none' }
  | { status: 'ambiguous'; ids: string[] }
  | { status: 'unavailable' };   // no reference rate to match with

function daysApart(a: string, b: string): number {
  return Math.abs(Math.round((parseLocalDate(a).getTime() - parseLocalDate(b).getTime()) / 86_400_000));
}

/** USD per INR (or whichever pair) that the bank actually applied. */
export function impliedRate(chargedCents: number, receiptTotalCents: number): number {
  return receiptTotalCents > 0 ? chargedCents / receiptTotalCents : 0;
}

/** Signed distance of the implied rate from the reference: 0.02 = 2% dearer. */
export function rateDeviation(chargedCents: number, receiptTotalCents: number, reference: number): number {
  return impliedRate(chargedCents, receiptTotalCents) / reference - 1;
}

// The epsilon keeps a charge at exactly 6% inside despite float division.
export function withinTolerance(deviation: number): boolean {
  return Math.abs(deviation) <= FX_TOLERANCE + 1e-9;
}

/** The one charge a receipt can belong to, if there is exactly one. */
export function matchReceipt(
  receipt: { totalCents: number; date: string },
  charges: ChargeCandidate[],
  reference: ReferenceRate | null,
  chargeCurrency = 'USD'
): MatchResult {
  if (!reference) return { status: 'unavailable' };
  const ids = charges
    .filter(
      (c) =>
        c.currency === chargeCurrency &&
        daysApart(c.date, receipt.date) <= CHARGE_WINDOW_DAYS &&
        withinTolerance(rateDeviation(Math.round(c.amount * 100), receipt.totalCents, reference.rate))
    )
    .map((c) => c.id);
  if (ids.length === 0) return { status: 'none' };
  return ids.length === 1 ? { status: 'matched', id: ids[0] } : { status: 'ambiguous', ids };
}

// --- Shares -----------------------------------------------------------------

/** A share of the receipt, expressed in the charge's currency. */
export function toChargedCents(shareCents: number, receiptTotalCents: number, chargedCents: number): number {
  if (receiptTotalCents <= 0) return 0;
  return Math.round((shareCents * chargedCents) / receiptTotalCents);
}

/** A dollar charge in the other currency, at a rate quoted as in ReferenceRate. */
export function convertCharge(chargedCents: number, reference: ReferenceRate): number {
  return Math.round(chargedCents / reference.rate);
}

/** "₹92.31 = $1", the way round people quote it. */
export function formatRate(rate: number): string {
  return `₹${(1 / rate).toFixed(2)} = $1`;
}

/** The receipt fields a history or review row shows; {} for ordinary splits. */
export function receiptFieldsOf(
  d: Partial<Pick<SplitDecision, 'receipt_currency' | 'receipt_total' | 'receipt_share'>> | undefined
): { receipt?: { currency: string; total: number; my_share: number } } {
  if (!d?.receipt_currency || d.receipt_total == null) return {};
  return {
    receipt: { currency: d.receipt_currency, total: d.receipt_total, my_share: d.receipt_share ?? 0 },
  };
}
