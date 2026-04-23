async function getFieldLabel(pool, entityType, fieldName) {
  const client = await pool.connect();
  try {
    const q = await client.query(
      `SELECT field_label
       FROM custom_field_definitions
       WHERE entity_type = $1 AND field_name = $2
       ORDER BY id DESC
       LIMIT 1`,
      [entityType, fieldName]
    );
    return q.rows[0]?.field_label || null;
  } finally {
    client.release();
  }
}

async function getFieldLabelWithFallback(pool, entityTypeCandidates, fieldName) {
  for (const entityType of entityTypeCandidates) {
    const label = await getFieldLabel(pool, entityType, fieldName);
    if (label) return label;
  }
  return null;
}

function normalizeKey(v) {
  return String(v || "")
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/g, "");
}

function parseRateValue(raw) {
  if (raw == null) return null;
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : null;
  const text = String(raw).trim();
  if (!text) return null;
  const cleaned = text.replace(/[^0-9.-]/g, "");
  const num = Number(cleaned);
  return Number.isFinite(num) ? num : null;
}

function extractRateFromCustomFields(customFields, rateLabel) {
  const cf = customFields && typeof customFields === "object" ? customFields : {};
  const byLabel = rateLabel ? parseRateValue(cf[rateLabel]) : null;
  if (byLabel != null) return byLabel;

  const byFieldName = parseRateValue(cf.Field_21);
  if (byFieldName != null) return byFieldName;

  const nLabel = normalizeKey(rateLabel || "");
  const matchedKey = Object.keys(cf).find((k) => {
    const nk = normalizeKey(k);
    return nk === nLabel || nk === normalizeKey("Field_21");
  });
  if (matchedKey) {
    const parsed = parseRateValue(cf[matchedKey]);
    if (parsed != null) return parsed;
  }
  return null;
}

function parseJsonObject(raw) {
  if (raw && typeof raw === "object") return raw;
  if (typeof raw === "string") {
    try {
      return JSON.parse(raw || "{}");
    } catch {
      return {};
    }
  }
  return {};
}

module.exports = function hiringManagerPortalTimecardsController(pool) {
  return {
    async home(req, res) {
      const hiringManagerId = Number(req.portalUser?.hiring_manager_id || 0);
      if (!hiringManagerId) return res.status(401).json({ success: false, message: "Unauthorized" });
      const hmPlacementLabel = await getFieldLabel(pool, "placements", "Field_20");
      if (!hmPlacementLabel) {
        return res.json({ success: true, totals: { submitted: 0, approved: 0, rejected: 0 }, recent: [] });
      }
      const client = await pool.connect();
      try {
        const totalsQ = await client.query(
          `SELECT t.status, COUNT(*)::int AS count
           FROM timecards t
           JOIN placements p ON p.id = t.placement_id
           WHERE (p.custom_fields->>$1) = $2
           GROUP BY t.status`,
          [hmPlacementLabel, String(hiringManagerId)]
        );
        const totals = { submitted: 0, approved: 0, rejected: 0 };
        for (const row of totalsQ.rows) {
          if (row.status in totals) totals[row.status] = row.count;
        }

        const recentQ = await client.query(
          `SELECT t.id, t.week_start_date, t.total_hours, t.status, t.updated_at,
                  js.first_name, js.last_name
           FROM timecards t
           JOIN placements p ON p.id = t.placement_id
           JOIN job_seekers js ON js.id = t.job_seeker_id
           WHERE (p.custom_fields->>$1) = $2
           ORDER BY t.updated_at DESC
           LIMIT 10`,
          [hmPlacementLabel, String(hiringManagerId)]
        );
        return res.json({ success: true, totals, recent: recentQ.rows });
      } finally {
        client.release();
      }
    },

    async list(req, res) {
      const hiringManagerId = Number(req.portalUser?.hiring_manager_id || 0);
      if (!hiringManagerId) return res.status(401).json({ success: false, message: "Unauthorized" });
      const hmPlacementLabel = await getFieldLabelWithFallback(
        pool,
        ["placements", "placement"],
        "Field_20"
      );
      const jobSeekerRateLabel = await getFieldLabelWithFallback(
        pool,
        ["job-seekers", "job_seekers", "jobseekers", "job-seeker", "job_seeker"],
        "Field_21"
      );
      if (!hmPlacementLabel) return res.json({ success: true, timecards: [] });
      const statusFilter = req.query.status ? String(req.query.status) : null;
      const client = await pool.connect();
      try {
        let sql = `SELECT t.*, js.first_name, js.last_name, js.custom_fields AS job_seeker_custom_fields, p.id AS placement_id
                   FROM timecards t
                   JOIN placements p ON p.id = t.placement_id
                   JOIN job_seekers js ON js.id = t.job_seeker_id
                   WHERE (p.custom_fields->>$1) = $2`;
        const params = [hmPlacementLabel, String(hiringManagerId)];
        if (statusFilter) {
          sql += ` AND t.status = $3`;
          params.push(statusFilter);
        }
        sql += ` ORDER BY t.week_start_date DESC, t.updated_at DESC`;
        const q = await client.query(sql, params);
        const timecards = q.rows.map((row) => {
          const custom = parseJsonObject(row.job_seeker_custom_fields);
          const rateFromCustom = extractRateFromCustomFields(custom, jobSeekerRateLabel);
          const rate = Number(rateFromCustom ?? 0);
          return { ...row, rate_per_hour: Number.isFinite(rate) ? rate : 0 };
        });
        return res.json({ success: true, timecards });
      } finally {
        client.release();
      }
    },

    async review(req, res) {
      const hiringManagerId = Number(req.portalUser?.hiring_manager_id || 0);
      if (!hiringManagerId) return res.status(401).json({ success: false, message: "Unauthorized" });
      const id = Number(req.params.id || 0);
      const action = String(req.body?.action || "").toLowerCase();
      const reason = req.body?.reason ? String(req.body.reason) : null;
      if (!id || !["approve", "reject"].includes(action)) {
        return res.status(400).json({ success: false, message: "Invalid review request" });
      }
      const hmPlacementLabel = await getFieldLabel(pool, "placements", "Field_20");
      if (!hmPlacementLabel) {
        return res.status(400).json({ success: false, message: "Placement manager mapping field is not configured" });
      }
      const client = await pool.connect();
      try {
        const owns = await client.query(
          `SELECT t.id
           FROM timecards t
           JOIN placements p ON p.id = t.placement_id
           WHERE t.id = $1
             AND (p.custom_fields->>$2) = $3`,
          [id, hmPlacementLabel, String(hiringManagerId)]
        );
        if (!owns.rows.length) return res.status(404).json({ success: false, message: "Timecard not found" });

        const updateSql =
          action === "approve"
            ? `UPDATE timecards
               SET status = 'approved', approved_at = NOW(), rejected_at = NULL, rejected_by = NULL, rejection_reason = NULL, updated_at = NOW()
               WHERE id = $1
               RETURNING *`
            : `UPDATE timecards
               SET status = 'rejected', rejected_at = NOW(), rejected_by = $2, rejection_reason = $3, updated_at = NOW()
               WHERE id = $1
               RETURNING *`;
        const values = action === "approve" ? [id] : [id, hiringManagerId, reason];
        const updated = await client.query(updateSql, values);
        return res.json({ success: true, timecard: updated.rows[0] || null });
      } finally {
        client.release();
      }
    },

    async invoices(req, res) {
      const hiringManagerId = Number(req.portalUser?.hiring_manager_id || 0);
      if (!hiringManagerId) return res.status(401).json({ success: false, message: "Unauthorized" });
      const hmPlacementLabel = await getFieldLabelWithFallback(
        pool,
        ["placements", "placement"],
        "Field_20"
      );
      const jobSeekerRateLabel = await getFieldLabelWithFallback(
        pool,
        ["job-seekers", "job_seekers", "jobseekers", "job-seeker", "job_seeker"],
        "Field_21"
      );
      if (!hmPlacementLabel) return res.json({ success: true, invoices: [] });
      const client = await pool.connect();
      try {
        const q = await client.query(
          `SELECT t.id AS timecard_id, t.week_start_date, t.total_hours,
                  js.first_name, js.last_name, js.custom_fields AS job_seeker_custom_fields
           FROM timecards t
           JOIN placements p ON p.id = t.placement_id
           JOIN job_seekers js ON js.id = t.job_seeker_id
           WHERE t.status = 'approved'
             AND (p.custom_fields->>$1) = $2
           ORDER BY t.week_start_date DESC`,
          [hmPlacementLabel, String(hiringManagerId)]
        );
        const invoices = q.rows.map((r) => {
          const custom = parseJsonObject(r.job_seeker_custom_fields);
          const rateFromCustom = extractRateFromCustomFields(custom, jobSeekerRateLabel);
          const rate = Number(rateFromCustom ?? 0);
          const hours = Number(r.total_hours || 0);
          return {
            timecard_id: r.timecard_id,
            job_seeker_name: `${r.first_name || ""} ${r.last_name || ""}`.trim(),
            week_start_date: r.week_start_date,
            hours,
            rate,
            total: Number((hours * rate).toFixed(2)),
          };
        });
        return res.json({ success: true, invoices });
      } finally {
        client.release();
      }
    },
  };
};
