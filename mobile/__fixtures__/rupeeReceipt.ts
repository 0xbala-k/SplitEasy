import { ParsedReceipt } from '@/lib/types';

// A Bengaluru restaurant bill, as the Worker returns it. The raw Gemini output
// it comes from is the matching fixture in workers/src/index.test.ts.
//   items 1,440.00 + 10% service 144.00 + CGST 2.5% 39.60 + SGST 2.5% 39.60
//   = 1,663.20, round off -0.20 → ₹1,663.00
export const rupeeReceipt: ParsedReceipt = {
  merchant: 'Udupi Garden',
  currency: 'INR',
  date: '2026-12-18',
  items: [
    { name: 'Paneer Tikka', quantity: 1, price_cents: 32000 },
    { name: 'Butter Naan', quantity: 4, price_cents: 24000 },
    { name: 'Dal Makhani', quantity: 1, price_cents: 34000 },
    { name: 'Veg Biryani', quantity: 1, price_cents: 38000 },
    { name: 'Fresh Lime Soda', quantity: 2, price_cents: 16000 },
  ],
  subtotal_cents: 144000,
  tax_cents: 7920,
  tip_cents: 14400,
  round_off_cents: -20,
  total_cents: 166300,
};

/** ECB rate for that day: ₹1,663.00 converts to $18.02. */
export const rupeeReference = { rate: 0.010833, date: '2026-12-18' };
/** What the card charged, 2.2% dearer. */
export const rupeeCharge = 18.42;
