/**
 * Hiring manager resolution by phone for Zoom SMS (custom_fields primary phone field).
 * Mirrors zoomSmsJobSeekerLookup.js; HM phones live in custom_fields only (Field_11).
 */
const CustomFieldDefinition = require("../models/customFieldDefinition");

const HM_PRIMARY_PHONE_FIELD_NAME = "Field_11";
const HM_ENTITY_TYPE = "hiring-managers";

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
async function findHiringManagerIdByPhoneForSms(pool, number) {
  if (!number) return null;
  const customFieldModel = new CustomFieldDefinition(pool);
  const client = await pool.connect();
  try {
    const norm = normalizePhone(number);
    const digits = norm ? String(norm).replace(/[^\d]/g, "") : "";
    const last10 = digits.length >= 10 ? digits.slice(-10) : digits;
    if (!last10) return null;

    const label = await customFieldModel.getFieldLabelByFieldName(
      HM_ENTITY_TYPE,
      HM_PRIMARY_PHONE_FIELD_NAME
    );
    if (!label) return null;
    const safeLabel = label.replace(/'/g, "''");
    const cfResult = await client.query(
      `SELECT id FROM hiring_managers
       WHERE RIGHT(regexp_replace(COALESCE(custom_fields->>'${safeLabel}', ''), '\\D', '', 'g'), 10) = $1
       ORDER BY id LIMIT 1`,
      [last10]
    );
    return cfResult.rows[0]?.id || null;
  } catch (error) {
    console.error("[Zoom SMS HM] Error finding hiring manager by phone:", error);
    return null;
  } finally {
    client.release();
  }
}

module.exports = { findHiringManagerIdByPhoneForSms, normalizePhoneForSmsHm: normalizePhone };
