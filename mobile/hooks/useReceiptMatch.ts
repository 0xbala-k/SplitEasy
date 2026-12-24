import { useEffect, useMemo, useState } from 'react';
import { getNewTransactions, getVacationPendingTransactions } from '@/lib/db';
import {
  ChargeCandidate, ReferenceRate, fetchReferenceRate, matchReceipt, rateDeviation, withinTolerance,
} from '@/lib/fx';
import { formatMoney } from '@/lib/money';
import { formatDayLabel, todayLocal } from '@/lib/date';
import { SplitDecision, Transaction } from '@/lib/types';

export type ReceiptMatch =
  | { status: 'checking' }
  | { status: 'ok' }
  | { status: 'confirm'; message: string };

interface Options {
  /** False unless the receipt and the charge are in different currencies. */
  enabled: boolean;
  charge: Transaction | undefined;
  receiptCurrency: string;
  receiptTotalCents: number;
  /** As printed; null when unread or entered by hand. */
  receiptDate: string | null;
  /**
   * The rupee total was typed in rather than read off a receipt. There is then
   * no receipt to have mixed up with another charge, only an amount to get
   * wrong, so other charges are not considered.
   */
  typed: boolean;
  /** The split being edited, while its original receipt still applies. */
  saved: SplitDecision | null;
}

/**
 * Does this receipt belong to the charge the user opened?
 *
 * The user picked the charge, so this never re-targets the split — it only
 * decides whether the pairing is safe to accept silently or has to be
 * confirmed by hand.
 */
export function useReceiptMatch({
  enabled, charge, receiptCurrency, receiptTotalCents, receiptDate, typed, saved,
}: Options): { match: ReceiptMatch; reference: ReferenceRate | null } {
  // Keyed so a result that lands after the receipt changed is ignored.
  const [loaded, setLoaded] = useState<{
    key: string; reference: ReferenceRate | null; others: Transaction[];
  } | null>(null);

  const chargeDate = charge?.date ?? null;
  // A misread future date has no rate; the charge's own date is close enough.
  const date = receiptDate && receiptDate <= todayLocal() ? receiptDate : chargeDate;
  const chargeId = charge?.id;
  const chargeCurrency = charge?.currency ?? 'USD';
  const vacationId = charge?.vacation_id ?? null;
  const key = `${chargeId}:${date}:${receiptCurrency}:${typed}`;
  const needsLookup = enabled && !saved && !!date;

  useEffect(() => {
    if (!needsLookup || !date) return;
    let ignored = false;
    (async () => {
      const [reference, unsplit, trip] = await Promise.all([
        fetchReferenceRate(date, receiptCurrency, chargeCurrency).catch(() => null),
        // Other charges only help spot a mix-up, so failing to list them is
        // not worth blocking the split over.
        typed ? [] : getNewTransactions().catch(() => []),
        !typed && vacationId ? getVacationPendingTransactions(vacationId).catch(() => []) : [],
      ]);
      if (ignored) return;
      const others = [...unsplit, ...trip].filter((t) => t.id !== chargeId);
      setLoaded({ key, reference, others });
    })();
    return () => { ignored = true; };
  }, [needsLookup, key, date, receiptCurrency, chargeCurrency, vacationId, chargeId, typed]);

  const savedReference = useMemo<ReferenceRate | null>(
    () =>
      saved?.reference_fx_rate && saved.reference_fx_date
        ? { rate: saved.reference_fx_rate, date: saved.reference_fx_date }
        : null,
    [saved]
  );
  const current = loaded?.key === key ? loaded : null;
  const reference = saved ? savedReference : current?.reference ?? null;

  const match = useMemo<ReceiptMatch>(() => {
    if (!enabled || !charge || !date) return { status: 'ok' };
    const chargedCents = Math.round(charge.amount * 100);
    // Already vetted when it was first split, unless the bank has since
    // changed the amount.
    if (saved && Math.round((saved.charged_amount ?? 0) * 100) === chargedCents) return { status: 'ok' };
    if (!saved && !current) return { status: 'checking' };
    if (!reference) {
      return {
        status: 'confirm',
        message: `Couldn't get an exchange rate to check ${typed ? 'this amount' : 'this receipt'} against the charge.`,
      };
    }

    const others = current?.others ?? [];
    const candidates: ChargeCandidate[] = [charge, ...others];
    const result = matchReceipt({ totalCents: receiptTotalCents, date }, candidates, reference, chargeCurrency);
    if (result.status === 'matched' && result.id === charge.id) return { status: 'ok' };

    const describe = (id: string) => {
      const t = others.find((o) => o.id === id);
      return t ? `${t.merchant_name} (${formatMoney(Math.round(t.amount * 100), t.currency)}, ${formatDayLabel(t.date)})` : '';
    };
    const deviation = rateDeviation(chargedCents, receiptTotalCents, reference.rate);
    if (!withinTolerance(deviation)) {
      const pct = Math.round(Math.abs(deviation) * 100);
      const better = result.status === 'matched' ? ` ${describe(result.id)} is a closer match.` : '';
      return {
        status: 'confirm',
        message: `The charge is ${pct}% ${deviation > 0 ? 'more' : 'less'} than ${typed ? 'this amount converts to. Check the total' : 'this receipt converts to, so they may not match'}.${better}`,
      };
    }
    if (result.status === 'ambiguous') {
      const other = result.ids.find((id) => id !== charge.id);
      return { status: 'confirm', message: `Another charge fits this receipt too: ${describe(other!)}.` };
    }
    return {
      status: 'confirm',
      message: `The receipt is dated ${formatDayLabel(date)}, but the charge is from ${formatDayLabel(charge.date)}.`,
    };
  }, [enabled, charge, date, saved, current, reference, receiptTotalCents, chargeCurrency, typed]);

  return { match, reference };
}
