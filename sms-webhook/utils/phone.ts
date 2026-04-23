/**
 * E.164-style normalization aligned with ZoomPhoneController.normalizePhone.
 * conversationId: stable key for 1:1 (or 1:few) SMS — all party numbers normalized,
 * deduplicated, sorted lexicographically, joined by "-".
 * Multiple to_members: every recipient participates in the same sorted set (group thread key).
 */

export function normalizePhone(number: string | null | undefined): string | null {
  if (number == null || number === "") return null;
  let n = String(number).trim().replace(/[^\d+]/g, "");
  if (!n) return null;
  if (!n.startsWith("+") && /^[0-9]+$/.test(n) && n.length >= 10) {
    const defaultCountry = process.env.DEFAULT_PHONE_COUNTRY_CODE || "1";
    n = `+${defaultCountry}${n}`;
  }
  return n;
}

/** Digits-only canonical form for sorting/comparison (retain full number as string). */
export function digitsOnly(e164ish: string): string {
  return e164ish.replace(/[^\d]/g, "");
}

/**
 * Build conversation id from sender + all to_members phone numbers.
 */
export function buildConversationId(
  from: string | null | undefined,
  recipients: Array<{ phone_number?: string | null }>
): string | null {
  const set = new Set<string>();
  const a = normalizePhone(from || undefined);
  if (a) set.add(digitsOnly(a));
  for (const m of recipients || []) {
    const p = normalizePhone(m?.phone_number || undefined);
    if (p) set.add(digitsOnly(p));
  }
  if (set.size === 0) return null;
  return Array.from(set).sort().join("-");
}
