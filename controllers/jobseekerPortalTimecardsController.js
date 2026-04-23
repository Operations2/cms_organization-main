// controllers/jobseekerPortalTimecardsController.js
// Timecards for job seeker portal: list, create, update, submit (portal auth only)

const Timecard = require("../models/timecard");
const Placement = require("../models/placement");
const Onboarding = require("../models/onboarding");

function getJobSeekerId(req) {
  return req.portalUser?.job_seeker_id ?? null;
}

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

function extractRateFromCustomFields(custom, rateLabel) {
  const cf = custom && typeof custom === "object" ? custom : {};
  const byLabel = rateLabel ? parseRateValue(cf?.[rateLabel]) : null;
  if (byLabel != null) return byLabel;

  const byFieldName = parseRateValue(cf?.Field_21);
  if (byFieldName != null) return byFieldName;

  const nLabel = normalizeKey(rateLabel || "");
  const matched = Object.entries(cf || {}).find(([k]) => {
    const nk = normalizeKey(k);
    return nk === nLabel || nk === normalizeKey("Field_21");
  });
  if (matched) {
    const parsed = parseRateValue(matched[1]);
    if (parsed != null) return parsed;
  }
  return null;
}

async function getJobSeekerRatePerHour(pool, jobSeekerId) {
  const rateLabel = await getFieldLabelWithFallback(
    pool,
    ["job-seekers", "job_seekers", "jobseekers", "job-seeker", "job_seeker"],
    "Field_21"
  );
  const client = await pool.connect();
  try {
    const q = await client.query(
      `SELECT custom_fields
       FROM job_seekers
       WHERE id = $1
       LIMIT 1`,
      [Number(jobSeekerId)]
    );
    const raw = q.rows[0]?.custom_fields;
    const custom =
      typeof raw === "string"
        ? (() => {
            try {
              return JSON.parse(raw || "{}");
            } catch {
              return {};
            }
          })()
        : raw && typeof raw === "object"
          ? raw
          : {};
    return Number(extractRateFromCustomFields(custom, rateLabel) ?? 0);
  } finally {
    client.release();
  }
}

function extractRateFromPlacement(placement, rateLabel) {
  const custom = placement?.customFields || placement?.custom_fields || {};
  const byLabel = rateLabel ? parseRateValue(custom?.[rateLabel]) : null;
  if (byLabel != null) return byLabel;

  const byFieldName = parseRateValue(custom?.Field_21);
  if (byFieldName != null) return byFieldName;

  const nLabel = normalizeKey(rateLabel || "");
  const matched = Object.entries(custom || {}).find(([k]) => {
    const nk = normalizeKey(k);
    return nk === nLabel || nk === normalizeKey("Field_21");
  });
  if (matched) {
    const parsed = parseRateValue(matched[1]);
    if (parsed != null) return parsed;
  }
  return parseRateValue(placement?.payRate) ?? null;
}

module.exports = function jobseekerPortalTimecardsController(pool) {
  const timecardModel = new Timecard(pool);
  const placementModel = new Placement(pool);
  const onboardingModel = new Onboarding(pool);

  return {
    async list(req, res) {
      try {
        const jobSeekerId = getJobSeekerId(req);
        if (!jobSeekerId) {
          return res.status(401).json({ success: false, message: "Unauthorized" });
        }
        const { from_week: fromWeek, to_week: toWeek, placement_id: placementId, status } = req.query;
        const timecards = await timecardModel.listByJobSeekerId(Number(jobSeekerId), {
          fromWeek: fromWeek || undefined,
          toWeek: toWeek || undefined,
          placementId: placementId ? Number(placementId) : undefined,
          status: status || undefined,
        });
        const jobSeekerRate = await getJobSeekerRatePerHour(pool, Number(jobSeekerId));
        const enriched = (timecards || []).map((t) => {
          return { ...t, rate_per_hour: Number.isFinite(jobSeekerRate) ? jobSeekerRate : 0 };
        });
        return res.json({ success: true, timecards: enriched });
      } catch (e) {
        console.error("[jobseekerPortalTimecards] list", e);
        return res.status(500).json({ success: false, message: "Server error" });
      }
    },

    async getById(req, res) {
      try {
        const jobSeekerId = getJobSeekerId(req);
        if (!jobSeekerId) {
          return res.status(401).json({ success: false, message: "Unauthorized" });
        }
        const id = Number(req.params.id);
        if (!id) return res.status(400).json({ success: false, message: "Invalid timecard id" });
        const timecard = await timecardModel.getById(id, jobSeekerId);
        if (!timecard) {
          return res.status(404).json({ success: false, message: "Timecard not found" });
        }
        return res.json({ success: true, timecard });
      } catch (e) {
        console.error("[jobseekerPortalTimecards] getById", e);
        return res.status(500).json({ success: false, message: "Server error" });
      }
    },

    async placements(req, res) {
      try {
        const jobSeekerId = getJobSeekerId(req);
        if (!jobSeekerId) {
          return res.status(401).json({ success: false, message: "Unauthorized" });
        }
        const access = await onboardingModel.canAccessTimecardDetails(jobSeekerId);
        if (!access.timecard_enabled) {
          return res.json({ success: true, ...access, placements: [] });
        }
        const jobSeekerRate = await getJobSeekerRatePerHour(pool, Number(jobSeekerId));
        const all = await placementModel.findByJobSeekerId(jobSeekerId);
        const approved = (all || []).filter(
          (p) => (p.status || "").toLowerCase() === "approved"
        );
        return res.json({
          success: true,
          ...access,
          placements: approved.map((p) => ({
            id: p.id,
            record_number: p.record_number,
            job_title: p.jobTitle,
            organization_name: p.organizationName,
            start_date: p.startDate,
            rate_per_hour: Number.isFinite(jobSeekerRate) ? jobSeekerRate : 0,
          })),
        });
      } catch (e) {
        console.error("[jobseekerPortalTimecards] placements", e);
        return res.status(500).json({ success: false, message: "Server error" });
      }
    },

    async access(req, res) {
      try {
        const jobSeekerId = getJobSeekerId(req);
        if (!jobSeekerId) {
          return res.status(401).json({ success: false, message: "Unauthorized" });
        }
        const access = await onboardingModel.canAccessTimecardDetails(jobSeekerId);
        return res.json({ success: true, ...access });
      } catch (e) {
        console.error("[jobseekerPortalTimecards] access", e);
        return res.status(500).json({ success: false, message: "Server error" });
      }
    },

    async create(req, res) {
      try {
        const jobSeekerId = getJobSeekerId(req);
        if (!jobSeekerId) {
          return res.status(401).json({ success: false, message: "Unauthorized" });
        }
        const placementId = Number(req.body.placement_id);
        if (!placementId) {
          return res.status(400).json({ success: false, message: "placement_id is required" });
        }
        const result = await timecardModel.create(jobSeekerId, placementId, req.body);
        if (result.error) {
          return res.status(400).json({ success: false, message: result.error });
        }
        const timecard = timecardModel._format(result.row);
        return res.status(201).json({ success: true, timecard });
      } catch (e) {
        console.error("[jobseekerPortalTimecards] create", e);
        return res.status(500).json({ success: false, message: "Server error" });
      }
    },

    async update(req, res) {
      try {
        const jobSeekerId = getJobSeekerId(req);
        if (!jobSeekerId) {
          return res.status(401).json({ success: false, message: "Unauthorized" });
        }
        const id = Number(req.params.id);
        if (!id) return res.status(400).json({ success: false, message: "Invalid timecard id" });
        const result = await timecardModel.update(id, jobSeekerId, req.body);
        if (result.error) {
          return res.status(400).json({ success: false, message: result.error });
        }
        const timecard = timecardModel._format(result.row);
        return res.json({ success: true, timecard });
      } catch (e) {
        console.error("[jobseekerPortalTimecards] update", e);
        return res.status(500).json({ success: false, message: "Server error" });
      }
    },

    async submit(req, res) {
      try {
        const jobSeekerId = getJobSeekerId(req);
        if (!jobSeekerId) {
          return res.status(401).json({ success: false, message: "Unauthorized" });
        }
        const id = Number(req.params.id);
        if (!id) return res.status(400).json({ success: false, message: "Invalid timecard id" });
        const result = await timecardModel.submit(id, jobSeekerId);
        if (result.error) {
          return res.status(400).json({ success: false, message: result.error });
        }
        const timecard = timecardModel._format(result.row);
        return res.json({ success: true, timecard });
      } catch (e) {
        console.error("[jobseekerPortalTimecards] submit", e);
        return res.status(500).json({ success: false, message: "Server error" });
      }
    },
  };
};
