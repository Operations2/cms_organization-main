/**
 * Shared job seeker resolution by phone (same logic as ZoomPhoneController.findJobSeekerIdByPhone).
 */
const CustomFieldDefinition = require("../models/customFieldDefinition");

const JS_PHONE_FIELD_NAMES = ["Field_11", "Field_12", "Field_13"];
const JS_ENTITY_TYPE = "job-seekers";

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
async function findJobSeekerIdByPhoneForSms(pool, number) {
  if (!number) return null;
  const customFieldModel = new CustomFieldDefinition(pool);
  const client = await pool.connect();
  try {
    const norm = normalizePhone(number);
    const digits = norm ? String(norm).replace(/[^\d]/g, "") : "";
    const last10 = digits.length >= 10 ? digits.slice(-10) : digits;
    if (!last10) return null;

    const labelEntries = await Promise.all(
      JS_PHONE_FIELD_NAMES.map(async (fieldName) => {
        const label = await customFieldModel.getFieldLabelByFieldName(JS_ENTITY_TYPE, fieldName);
        return { fieldName, label };
      })
    );

    for (const { label } of labelEntries) {
      if (!label) continue;
      const safeLabel = label.replace(/'/g, "''");
      const cfResult = await client.query(
        `SELECT id FROM job_seekers
         WHERE RIGHT(regexp_replace(COALESCE(custom_fields->>'${safeLabel}', ''), '\\D', '', 'g'), 10) = $1
         ORDER BY id LIMIT 1`,
        [last10]
      );
      if (cfResult.rows[0]) return cfResult.rows[0].id;
    }

    const fallbackResult = await client.query(
      `SELECT id FROM job_seekers
       WHERE RIGHT(regexp_replace(COALESCE(phone, ''), '\\D', '', 'g'), 10) = $1
          OR RIGHT(regexp_replace(COALESCE(mobile_phone, ''), '\\D', '', 'g'), 10) = $1
       ORDER BY id LIMIT 1`,
      [last10]
    );
    return fallbackResult.rows[0]?.id || null;
  } catch (error) {
    console.error("[Zoom SMS] Error finding job seeker by phone:", error);
    return null;
  } finally {
    client.release();
  }
}

module.exports = { findJobSeekerIdByPhoneForSms, normalizePhoneForSms: normalizePhone };
