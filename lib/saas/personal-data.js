// Spots text that looks like it holds personal data (email, phone, order/invoice number). Used to WARN before a
// visitor's question becomes a Q&A that other customers can see; it can miss things, so it never replaces a check by eye.
const EMAIL = /[\p{L}\p{N}._%+-]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+/u;
const PHONE = /(?<![\p{L}\p{N}])\+?\(?\d(?:[\s().-]{0,2}\d){7,14}(?![\p{L}\p{N}])/gu;
const RECORD_WORD = /\b(?:orders?|invoices?|inv|bills?|bookings?|tickets?|ref(?:erence)?|transactions?|txn|customers?|accounts?|shipments?|awb|po)\b[\s:#.-]*(?:(?:no|number|num|id)\b[\s:#.-]*)?(?:is\s+)?(?=[\p{L}\d/-]*\d{3})[\p{L}\d/-]+/iu;
const RECORD_CODE = /\b[a-z]{2,6}(?:[-/#]\d{3,}|\d{4,})\b|(?<![\p{L}\p{N}&])#\s?\d{3,}/iu;
export const PERSONAL_LABELS = { email: "an email address", phone: "a phone number", record: "an order or invoice number" };

// 10–15 digits, or 8+ after a "+": dates (2026-01-31) and prices stay out
const isPhone = (m) => { const d = m.replace(/\D/g, "").length; return d <= 15 && d >= (m.startsWith("+") ? 8 : 10); };

// → ["email", "phone", "record"] (those found)
export function personalDataIn(text) {
  // Full-width and Devanagari digits count as digits
  const t = String(text ?? "").normalize("NFKC").replace(/[०-९]/g, (c) => String(c.charCodeAt(0) - 0x966));
  const out = [];
  if (EMAIL.test(t)) out.push("email");
  if ((t.match(PHONE) || []).some(isPhone)) out.push("phone");
  if (RECORD_WORD.test(t) || RECORD_CODE.test(t)) out.push("record");
  return out;
}
