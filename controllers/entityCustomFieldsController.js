const HiringManager = require("../models/hiringManager");
const Organization = require("../models/organization");
const Job = require("../models/job");
const JobSeeker = require("../models/jobseeker");
const Lead = require("../models/lead");
const Task = require("../models/task");
const Placement = require("../models/placement");

/**
 * Map admin / frontend entity slugs to the internal handler key (one table / model).
 */
function normalizeEntityType(raw) {
  const s = String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/_/g, "-");
  const aliases = {
    "jobs-direct-hire": "jobs",
    "jobs-executive-search": "jobs",
    "placements-direct-hire": "placements",
    "placements-executive-search": "placements",
  };
  return aliases[s] || s;
}

const SUPPORTED = new Set([
  "job-seekers",
  "hiring-managers",
  "organizations",
  "jobs",
  "placements",
  "tasks",
  "leads",
]);

/**
 * Accept only JSON-serializable primitives per key (avoids prototype pollution / odd payloads).
 */
function sanitizeCustomFieldsPatch(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const out = {};
  for (const k of Object.keys(input)) {
    if (k.length === 0 || k.length > 256) continue;
    const v = input[k];
    if (v === null || v === undefined) continue;
    const t = typeof v;
    if (t === "string" || t === "number" || t === "boolean") {
      out[k] = v;
    }
  }
  return Object.keys(out).length ? out : null;
}

class EntityCustomFieldsController {
  constructor(pool) {
    this.pool = pool;
    this.hiringManagerModel = new HiringManager(pool);
    this.organizationModel = new Organization(pool);
    this.jobModel = new Job(pool);
    this.jobSeekerModel = new JobSeeker(pool);
    this.leadModel = new Lead(pool);
    this.taskModel = new Task(pool);
    this.placementModel = new Placement(pool);
    this.patchCustomFields = this.patchCustomFields.bind(this);
  }

  /**
   * PATCH body: { customFields: { [field_label]: value } }  (or custom_fields)
   * Merges into existing JSONB custom_fields the same way each entity's update() does.
   */
  async patchCustomFields(req, res) {
    try {
      const entityType = normalizeEntityType(req.params.entityType);
      const recordId = req.params.id;

      if (!SUPPORTED.has(entityType)) {
        return res.status(400).json({
          success: false,
          message: `Unsupported entityType for custom field patch: ${req.params.entityType}`,
        });
      }

      if (!recordId || isNaN(parseInt(String(recordId), 10))) {
        return res.status(400).json({
          success: false,
          message: "Invalid record id",
        });
      }

      const raw =
        req.body?.customFields !== undefined
          ? req.body.customFields
          : req.body?.custom_fields;
      const customFields = sanitizeCustomFieldsPatch(raw);
      if (!customFields) {
        return res.status(400).json({
          success: false,
          message: "customFields must be a non-empty object with string/number/boolean values",
        });
      }

      const userId = req.user?.id ?? null;
      const userRole = req.user?.role ?? null;

      let record = null;
      let responseKey = "record";

      switch (entityType) {
        case "hiring-managers": {
          record = await this.hiringManagerModel.update(
            recordId,
            { customFields },
            userId,
            userRole
          );
          responseKey = "hiringManager";
          break;
        }
        case "organizations": {
          record = await this.organizationModel.update(
            recordId,
            { customFields },
            userId,
            userRole
          );
          responseKey = "organization";
          break;
        }
        case "jobs": {
          // Match jobController: full permission path uses null userId on model
          record = await this.jobModel.update(recordId, { customFields }, null);
          responseKey = "job";
          break;
        }
        case "job-seekers": {
          record = await this.jobSeekerModel.update(
            recordId,
            { customFields },
            null
          );
          responseKey = "jobSeeker";
          break;
        }
        case "leads": {
          record = await this.leadModel.update(recordId, { customFields }, null);
          responseKey = "lead";
          break;
        }
        case "tasks": {
          record = await this.taskModel.update(recordId, { customFields }, null);
          responseKey = "task";
          break;
        }
        case "placements": {
          record = await this.placementModel.update(
            recordId,
            { customFields },
            userId
          );
          responseKey = "placement";
          break;
        }
        default:
          return res.status(400).json({
            success: false,
            message: "Unsupported entity type",
          });
      }

      if (!record) {
        return res.status(404).json({
          success: false,
          message: "Record not found or you do not have permission to update it",
        });
      }

      return res.status(200).json({
        success: true,
        message: "Custom fields updated",
        entityType,
        id: parseInt(String(recordId), 10),
        [responseKey]: record,
      });
    } catch (error) {
      console.error("entityCustomFields.patchCustomFields:", error);
      const msg = error.message || "Update failed";

      if (/not found/i.test(msg)) {
        return res.status(404).json({ success: false, message: msg });
      }
      if (/permission/i.test(msg)) {
        return res.status(403).json({ success: false, message: msg });
      }

      return res.status(500).json({
        success: false,
        message: "An error occurred while updating custom fields",
        error:
          process.env.NODE_ENV === "production" ? undefined : msg,
      });
    }
  }
}

module.exports = EntityCustomFieldsController;
module.exports.normalizeEntityType = normalizeEntityType;
module.exports.SUPPORTED_ENTITY_TYPES_FOR_CUSTOM_FIELD_PATCH = SUPPORTED;
