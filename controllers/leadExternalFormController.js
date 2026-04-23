const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const Lead = require("../models/lead");
const Job = require("../models/job");
const CustomFieldDefinition = require("../models/customFieldDefinition");

const LOG_DIR = path.join(__dirname, "..", "logs");
const LOG_FILE = path.join(LOG_DIR, "lead-external-import.log");

function timingSafeStringEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Resolve secret from X-Lead-Import-Secret or Authorization: Bearer <secret>
 */
function getProvidedSecret(req) {
  const header =
    req.get("x-lead-import-secret") ||
    req.get("X-Lead-Import-Secret") ||
    "";
  if (typeof header === "string" && header.length > 0) return header.trim();
  const auth = req.get("authorization") || "";
  if (auth.startsWith("Bearer ") || auth.startsWith("bearer ")) {
    return auth.slice(7).trim();
  }
  return "";
}

function verifyLeadImportSecret(req) {
  const expected = process.env.LEAD_EXTERNAL_FORM_SECRET;
  if (!expected || String(expected).trim() === "") {
    return { ok: false, reason: "not_configured" };
  }
  const provided = getProvidedSecret(req);
  if (!provided) return { ok: false, reason: "missing" };
  if (!timingSafeStringEqual(provided, String(expected).trim())) {
    return { ok: false, reason: "invalid" };
  }
  return { ok: true };
}

function redactHeaders(raw) {
  const headers = { ...raw };
  const redactKeys = [
    "x-lead-import-secret",
    "authorization",
    "cookie",
    "set-cookie",
  ];
  for (const k of Object.keys(headers)) {
    if (redactKeys.includes(k.toLowerCase())) {
      headers[k] = "[REDACTED]";
    }
  }
  return headers;
}

function appendLogLine(entry) {
  fs.mkdirSync(LOG_DIR, { recursive: true });
  fs.appendFileSync(LOG_FILE, JSON.stringify(entry) + "\n", "utf8");
}

async function resolveJobIdForField23(pool, body) {
  const jobModel = new Job(pool);
  const rawRecordNumber = body.Field_23;
  if (rawRecordNumber !== undefined && rawRecordNumber !== null && String(rawRecordNumber).trim() !== "") {
    const byRecordNumber = await jobModel.getByRecordNumber(rawRecordNumber);
    if (byRecordNumber && byRecordNumber.id) {
      return byRecordNumber.id;
    }
  }

  const publishedTitle = body.published_job_title;
  if (!publishedTitle || String(publishedTitle).trim() === "") {
    return null;
  }

  const client = await pool.connect();
  try {
    const query = `
      SELECT id
      FROM jobs
      WHERE job_title = $1
      ORDER BY id DESC
      LIMIT 1
    `;
    const result = await client.query(query, [String(publishedTitle).trim()]);
    return result.rows[0]?.id ?? null;
  } finally {
    client.release();
  }
}

async function buildCustomFieldsFromIncoming(pool, body) {
  const customFieldModel = new CustomFieldDefinition(pool);
  const customFields = {};

  const extraFieldValues = {
    Field_69: "Frontend Form",
    Field_70: new Date().toISOString(),
    Field_4: "New",
  };

  const merged = { ...body, ...extraFieldValues };
  delete merged.published_job_title;
  delete merged.custom_fields;

  // Normalize keys like "Field 69" -> "Field_69" for safer matching.
  for (const key of Object.keys(merged)) {
    const normalized = key.replace(/^Field\s+(\d+)$/i, "Field_$1");
    if (normalized !== key && !Object.prototype.hasOwnProperty.call(merged, normalized)) {
      merged[normalized] = merged[key];
    }
  }

  if (Object.prototype.hasOwnProperty.call(merged, "Field_23")) {
    const resolvedJobId = await resolveJobIdForField23(pool, merged);
    if (resolvedJobId !== null) {
      merged.Field_23 = resolvedJobId;
    }
  }

  const fieldNames = Object.keys(merged).filter((key) => /^Field_\d+$/.test(key));

  for (const fieldName of fieldNames) {
    const value = merged[fieldName];
    if (value === undefined) continue;

    const label = await customFieldModel.getFieldLabelByFieldName("leads", fieldName);
    // Store ONLY field_label keys as requested.
    if (label && String(label).trim() !== "") {
      customFields[String(label).trim()] = value;
    }
  }

  return customFields;
}

/**
 * POST /api/leads/public/import-form
 * Verifies LEAD_EXTERNAL_FORM_SECRET, logs incoming payload, maps incoming lead fields
 * to custom_fields (using field_name -> field_label lookup), then creates the lead.
 */
async function handleLeadExternalFormImport(req, res, pool) {
  const auth = verifyLeadImportSecret(req);
  if (!auth.ok) {
    if (auth.reason === "not_configured") {
      return res.status(503).json({
        success: false,
        message: "Lead external form import is not configured (LEAD_EXTERNAL_FORM_SECRET)",
      });
    }
    return res.status(401).json({
      success: false,
      message: "Invalid or missing import secret",
    });
  }

  const body =
    req.body && typeof req.body === "object" && !Array.isArray(req.body)
      ? req.body
      : {};

  if (!pool) {
    return res.status(500).json({
      success: false,
      message: "Database pool not available",
    });
  }

  const logEntry = {
    ts: new Date().toISOString(),
    ip: req.ip,
    method: req.method,
    path: req.originalUrl || req.path,
    headers: redactHeaders(req.headers || {}),
    body,
  };
  try {
    appendLogLine(logEntry);
  } catch (err) {
    console.error("leadExternalForm: failed to write log file:", err);
    return res.status(500).json({
      success: false,
      message: "Failed to write import log",
    });
  }

  try {
    const custom_fields = await buildCustomFieldsFromIncoming(pool, body);
    const leadModel = new Lead(pool);

    const leadData = {
      firstName: String(body.Field_1 || body["First Name"] || "External").trim() || "External",
      lastName: String(body.Field_2 || body["Last Name"] || "Lead").trim() || "Lead",
      status: "Active",
      userId: Number.parseInt(String(process.env.LEAD_EXTERNAL_FORM_OWNER_USER_ID || "1"), 10) || 1,
      custom_fields,
    };

    const lead = await leadModel.create(leadData);

    return res.status(201).json({
      success: true,
      logged: true,
      created: true,
      leadId: lead?.id,
      message: "Received, mapped, and lead created",
    });
  } catch (error) {
    console.error("leadExternalForm: failed to map/create lead:", error);
    return res.status(500).json({
      success: false,
      message: "Received and logged, but failed to create lead",
      error: process.env.NODE_ENV === "production" ? undefined : error.message,
    });
  }
}

module.exports = {
  handleLeadExternalFormImport,
};
