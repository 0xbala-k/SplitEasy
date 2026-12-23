export interface ParsedItem { name: string; quantity: number; price_cents: number }
export interface ParsedReceipt {
  merchant: string | null;
  /** ISO 4217 code. 'USD' unless the receipt gives evidence of something else. */
  currency: string;
  /** Calendar date printed on the receipt ("YYYY-MM-DD"), or null. */
  date: string | null;
  items: ParsedItem[];
  subtotal_cents: number | null;
  tax_cents: number;        // includes CGST + SGST / IGST
  tip_cents: number;        // includes any service charge
  round_off_cents: number;  // signed "Round off" / "R/O" adjustment, usually 0
  total_cents: number | null;
}

// Raw shape returned by Gemini per RECEIPT_SCHEMA — all money fields are
// strings (e.g. "12.99") so we control rounding ourselves instead of trusting
// float-typed JSON output.
interface RawReceiptItem {
  name?: unknown;
  quantity?: unknown;
  price?: unknown;
}
interface RawReceipt {
  merchant?: unknown;
  currency?: unknown;
  currency_marks?: unknown;
  gstin?: unknown;
  date?: unknown;
  items?: unknown;
  subtotal?: unknown;
  tax?: unknown;
  cgst?: unknown;
  sgst?: unknown;
  igst?: unknown;
  tip?: unknown;
  service_charge?: unknown;
  round_off?: unknown;
  total?: unknown;
}

const MAX_ITEMS = 200;

// OpenAPI-3.0 subset schema passed to Gemini's responseSchema. Money fields
// are deliberately typed as strings — a number-typed schema invites float
// artifacts like 12.989999999; a string parsed by our own strict regex is
// deterministic.
export const RECEIPT_SCHEMA = {
  type: 'object',
  properties: {
    merchant: { type: 'string', nullable: true },
    currency: { type: 'string', nullable: true },
    currency_marks: { type: 'string', nullable: true },
    gstin: { type: 'string', nullable: true },
    date: { type: 'string', nullable: true },
    items: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          quantity: { type: 'integer', nullable: true },
          price: { type: 'string' },
        },
        required: ['name', 'price'],
      },
    },
    subtotal: { type: 'string', nullable: true },
    tax: { type: 'string', nullable: true },
    cgst: { type: 'string', nullable: true },
    sgst: { type: 'string', nullable: true },
    igst: { type: 'string', nullable: true },
    tip: { type: 'string', nullable: true },
    service_charge: { type: 'string', nullable: true },
    round_off: { type: 'string', nullable: true },
    total: { type: 'string', nullable: true },
  },
  required: ['items', 'currency'],
} as const;

export const RECEIPT_PROMPT =
  'You are extracting structured data from a photo of a receipt. Extract only ' +
  'the itemized line items — do not include subtotal, tax, tip, discount, ' +
  'round-off, or service-charge lines in the items array. For each item, "price" is the ' +
  'LINE TOTAL for that item (already multiplied by quantity, not the per-unit ' +
  'price). If a value is not present on the receipt, return null for it rather ' +
  'than guessing. ' +
  '"currency" is the ISO 4217 code of the printed amounts, e.g. "USD" or ' +
  '"INR". "currency_marks" is every currency symbol or code printed on the ' +
  'receipt, copied exactly, e.g. "$", "₹", "Rs." or "INR"; null if there are ' +
  'none. "gstin" is the 15-character Indian GSTIN / GST number if one is ' +
  'printed. "date" is the purchase date as YYYY-MM-DD; Indian receipts print ' +
  'the day before the month. ' +
  'Copy amounts exactly as printed, including Indian digit grouping such as ' +
  '1,23,456.00. Put CGST in "cgst", SGST or UTGST in "sgst", and IGST in ' +
  '"igst" — the amount charged, not the percentage — adding up lines that ' +
  'repeat at different rates. "tax" is for any other tax (sales tax, VAT). ' +
  'Put a service charge in "service_charge", not in "tip". Put a "Round off" ' +
  'or "R/O" line in "round_off", with a minus sign if it reduces the total. ' +
  '"total" is the final amount payable. If the image is not a receipt, return an empty items array.';

export const GEMINI_ENDPOINT = 'https://generativelanguage.googleapis.com';
const DEFAULT_GEMINI_MODEL = 'gemini-3.5-flash-lite';

/**
 * Money as printed → integer minor units (cents or paise), or null.
 *
 * Grouping commas are stripped rather than validated, so Western (123,456.00)
 * and Indian (1,23,456.00) grouping both parse.
 */
export function parseMoneyToCents(s: string | null | undefined): number | null {
  if (typeof s !== 'string') return null;
  let cleaned = s
    .replace(/[\s ]/g, '')
    .replace(/INR|Rs\.?|₹/gi, '')
    // "450/-" is the usual Indian way of closing off a whole-rupee amount.
    .replace(/\/[-–—=]$/, '')
    .replace(/[$€£,]/g, '')
    .replace(/^[−–—]/, '-');
  // Accounting-style negatives: "(0.40)" and "(-)0.40".
  const parens = cleaned.match(/^\((\d[\d.]*)\)$/);
  if (parens) cleaned = `-${parens[1]}`;
  cleaned = cleaned.replace(/^\(([+-])\)/, '$1').replace(/^\+/, '');
  if (!/^-?\d{1,7}(\.\d{1,2})?$/.test(cleaned)) return null;
  return Math.round(parseFloat(cleaned) * 100);
}

const text = (v: unknown): string => (typeof v === 'string' ? v : '');
const money = (v: unknown): number | null => parseMoneyToCents(text(v));

const GSTIN_RE = /\b\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]\b/;
// "Rs" as its own token: "Rs 450", "Rs.450", "(Rs)" — but not "hrs" or "Rsvp".
const RS_RE = /(^|[^A-Za-z])Rs\.?(?![A-Za-z])/i;
// Countries that also print "Rs" but whose rupee is not India's.
const OTHER_RUPEES = new Set(['PKR', 'LKR', 'NPR', 'MUR', 'SCR']);

/**
 * The receipt's currency: the model's answer, checked against what is printed.
 *
 * Printed evidence outranks the model in both directions — a ₹ makes it INR
 * whatever the model said, and a bare $ stops the model calling it INR.
 */
export function detectCurrency(raw: unknown): string {
  const r = (raw && typeof raw === 'object' ? raw : {}) as RawReceipt;
  const itemPrices = Array.isArray(r.items) ? r.items.map((i) => text(i?.price)) : [];
  const printed = [
    r.currency_marks, r.subtotal, r.tax, r.cgst, r.sgst, r.igst,
    r.tip, r.service_charge, r.round_off, r.total, ...itemPrices,
  ].map(text).join(' ');

  const code = text(r.currency).trim().toUpperCase();
  const model = /^[A-Z]{3}$/.test(code) ? code : null;

  if (/₹|(^|[^A-Za-z])INR(?![A-Za-z])/i.test(printed)) return 'INR';
  if (GSTIN_RE.test(text(r.gstin).toUpperCase().replace(/\s/g, ' '))) return 'INR';
  if (RS_RE.test(printed)) return model && OTHER_RUPEES.has(model) ? model : 'INR';
  if (model === 'INR' && /\$|USD/i.test(printed)) return 'USD';
  return model ?? 'USD';
}

function normalizeDate(v: unknown): string | null {
  const m = text(v).trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  // Round-trips through UTC to reject impossible days such as 2026-02-31.
  const iso = `${m[1]}-${m[2]}-${m[3]}`;
  const d = new Date(`${iso}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === iso ? iso : null;
}

/**
 * Tax and round-off for a receipt that breaks GST out into components.
 *
 * The printed total arbitrates two things the lines alone cannot settle:
 * whether "tax" repeats the GST components or adds to them (VAT on alcohol),
 * and whether the prices already include GST, as MRP-priced shop bills do.
 * With nothing to arbitrate, or no reading that fits, the components stand.
 */
function resolveIndianTax(
  components: number, otherTax: number | null, roundOff: number,
  baseCents: number, totalCents: number | null
): { tax: number; roundOff: number } {
  const fallback = { tax: components, roundOff };
  if (totalCents === null) return fallback;
  const taxes = [components];
  if (otherTax) taxes.push(components + otherTax, otherTax);
  taxes.push(0);
  for (const tax of taxes) {
    // A round-off is often printed without its sign.
    for (const ro of roundOff === 0 ? [0] : [roundOff, -roundOff]) {
      if (Math.abs(baseCents + tax + ro - totalCents) <= 2) return { tax, roundOff: ro };
    }
  }
  return fallback;
}

export function normalizeReceipt(raw: unknown): ParsedReceipt {
  const r = (raw && typeof raw === 'object' ? raw : {}) as RawReceipt;

  const merchant = typeof r.merchant === 'string' ? r.merchant : null;

  const rawItems = Array.isArray(r.items) ? r.items : [];
  const items: ParsedItem[] = [];
  for (const entry of rawItems) {
    if (items.length >= MAX_ITEMS) break;
    if (!entry || typeof entry !== 'object') continue;
    const it = entry as RawReceiptItem;
    const name = typeof it.name === 'string' ? it.name.trim() : '';
    if (!name) continue;
    const priceCents = parseMoneyToCents(typeof it.price === 'string' ? it.price : null);
    if (priceCents === null) continue;
    const quantity = typeof it.quantity === 'number' && Number.isFinite(it.quantity) ? it.quantity : 1;
    items.push({ name, quantity, price_cents: priceCents });
  }

  const subtotalCents = parseMoneyToCents(typeof r.subtotal === 'string' ? r.subtotal : null);
  const totalCents = parseMoneyToCents(typeof r.total === 'string' ? r.total : null);
  // A service charge is tip-like: it is split the same way a tip is.
  const tipCents = (money(r.tip) ?? 0) + (money(r.service_charge) ?? 0);
  let roundOffCents = money(r.round_off) ?? 0;

  const parsedTax = money(r.tax);
  const gstParts = [money(r.cgst), money(r.sgst), money(r.igst)];
  const hasGst = gstParts.some((c) => c !== null && c !== 0);
  let taxCents: number;
  if (hasGst) {
    const gst = gstParts.reduce<number>((sum, c) => sum + (c ?? 0), 0);
    const itemsCents = items.reduce((sum, it) => sum + it.price_cents, 0);
    ({ tax: taxCents, roundOff: roundOffCents } = resolveIndianTax(
      gst, parsedTax, roundOffCents, itemsCents + tipCents, totalCents
    ));
  } else if (parsedTax !== null) {
    taxCents = parsedTax;
  } else if (subtotalCents !== null && totalCents !== null) {
    taxCents = Math.max(0, totalCents - subtotalCents - tipCents - roundOffCents);
  } else {
    taxCents = 0;
  }

  return {
    merchant,
    currency: detectCurrency(raw),
    date: normalizeDate(r.date),
    items,
    subtotal_cents: subtotalCents,
    tax_cents: taxCents,
    tip_cents: tipCents,
    round_off_cents: roundOffCents,
    total_cents: totalCents,
  };
}

export interface GeminiEnv {
  GEMINI_API_KEY: string;
  GEMINI_MODEL?: string;
}

// Calls the Gemini generateContent API with the receipt image, verbatim.
// The base64 string must never be decoded/re-encoded here — Cloudflare
// Workers bill CPU time, and a synchronous re-encode of a few-hundred-KB
// string would cost real CPU budget for no reason (awaiting fetch does not).
export async function callGemini(env: GeminiEnv, base64: string, mimeType: string): Promise<Response> {
  const model = env.GEMINI_MODEL || DEFAULT_GEMINI_MODEL;
  const url = `${GEMINI_ENDPOINT}/v1beta/models/${model}:generateContent`;
  return fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': env.GEMINI_API_KEY,
    },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: RECEIPT_PROMPT }] },
      contents: [{ role: 'user', parts: [{ inline_data: { mime_type: mimeType, data: base64 } }] }],
      generationConfig: {
        responseMimeType: 'application/json',
        responseSchema: RECEIPT_SCHEMA,
        temperature: 0,
        // Gemini 3.x models think by default; on gemini-3.8-flash that pushed a
        // 24-line Costco receipt past the timeout. Transcription doesn't
        // need deep reasoning, so keep it at "low".
        thinkingConfig: { thinkingLevel: 'low' },
      },
    }),
    // Long receipts legitimately take 20s+; the client has no timeout of
    // its own, so this is the only cap.
    signal: AbortSignal.timeout(45_000),
  });
}
