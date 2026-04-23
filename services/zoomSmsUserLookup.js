/**
 * Match CMS users by phone for Zoom SMS notes (created_by).
 * Uses last-10-digit match on users.phone and users.phone2 (same idea as job seeker SMS lookup).
 */

function normalizePhone(number) {
  if (!number) return null;
  let n = String(number).trim().replace(/[^\d+]/g, "");
  if (!n) return null;
  if (!n.startsWith("+") && /^[0-9]+$/.test(n) && n.length >= 10) {
    const defaultCountry = process.env.DEFAULT_PHONE_COUNTRY_CODE || "1";
    n = `+${defaultCountry}${n}`;
  }
  return n;
}

/**
 * @param {import('pg').Pool} pool
 * @param {string|null|undefined} number
 * @returns {Promise<number|null>}
 */
async function findUserIdByPhoneForSms(pool, number) {
  if (!number) return null;
  const norm = normalizePhone(number);
  const digits = norm ? String(norm).replace(/[^\d]/g, "") : "";
  const last10 = digits.length >= 10 ? digits.slice(-10) : digits;
  if (!last10) return null;

  const client = await pool.connect();
  try {
    const r = await client.query(
      `SELECT id FROM users
       WHERE (status IS NULL OR status = true)
         AND (
           RIGHT(regexp_replace(COALESCE(phone, ''), '\\D', '', 'g'), 10) = $1
           OR RIGHT(regexp_replace(COALESCE(phone2, ''), '\\D', '', 'g'), 10) = $1
         )
       ORDER BY id
       LIMIT 1`,
      [last10]
    );
    return r.rows[0]?.id ?? null;
  } catch (error) {
    console.error("[Zoom SMS] Error finding user by phone:", error);
    return null;
  } finally {
    client.release();
  }
}

module.exports = { findUserIdByPhoneForSms, normalizePhoneForSmsUser: normalizePhone };
