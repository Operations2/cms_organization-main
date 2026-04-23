const jwt = require("jsonwebtoken");
const bcrypt = require("bcryptjs");
const HiringManagerPortalAccount = require("../models/hiringManagerPortalAccount");

class HiringManagerPortalAuthController {
  constructor(pool) {
    this.pool = pool;
    this.accountModel = new HiringManagerPortalAccount(pool);

    this.initTables = this.initTables.bind(this);
    this.portalAuth = this.portalAuth.bind(this);
    this.login = this.login.bind(this);
    this.me = this.me.bind(this);
    this.profile = this.profile.bind(this);
    this.logout = this.logout.bind(this);
    this.changePassword = this.changePassword.bind(this);
  }

  async initTables() {
    await this.accountModel.initTable();
  }

  portalAuth(req, res, next) {
    try {
      const token =
        req.headers.authorization?.startsWith("Bearer ")
          ? req.headers.authorization.split(" ")[1]
          : null;
      if (!token) {
        return res.status(401).json({ success: false, message: "Unauthorized" });
      }
      const payload = jwt.verify(token, process.env.JWT_SECRET);
      req.portalUser = payload;
      next();
    } catch {
      return res.status(401).json({ success: false, message: "Invalid token" });
    }
  }

  async login(req, res) {
    const { email, password } = req.body || {};
    if (!email || !password) {
      return res.status(400).json({ success: false, message: "email and password are required" });
    }
    const client = await this.pool.connect();
    try {
      const q = await client.query(
        `SELECT id, hiring_manager_id, email, password_hash, must_reset_password
         FROM hiring_manager_portal_accounts
         WHERE LOWER(email) = LOWER($1)
         LIMIT 1`,
        [String(email).trim()]
      );
      const row = q.rows[0];
      if (!row) return res.status(401).json({ success: false, message: "Invalid credentials" });
      const ok = await bcrypt.compare(String(password), row.password_hash);
      if (!ok) return res.status(401).json({ success: false, message: "Invalid credentials" });

      const token = jwt.sign(
        {
          portal_account_id: row.id,
          hiring_manager_id: row.hiring_manager_id,
          email: row.email,
          type: "HIRING_MANAGER_PORTAL",
        },
        process.env.JWT_SECRET,
        { expiresIn: "7d" }
      );
      return res.json({ success: true, message: "Logged in", token, must_reset_password: row.must_reset_password });
    } finally {
      client.release();
    }
  }

  async me(req, res) {
    const client = await this.pool.connect();
    try {
      const { hiring_manager_id } = req.portalUser;
      const q = await client.query(
        `SELECT id, first_name, last_name, email
         FROM hiring_managers
         WHERE id = $1`,
        [Number(hiring_manager_id)]
      );
      return res.json({ success: true, hiring_manager: q.rows[0] || null });
    } finally {
      client.release();
    }
  }

  async profile(req, res) {
    const client = await this.pool.connect();
    try {
      const { hiring_manager_id } = req.portalUser;
      const q = await client.query(
        `SELECT id, first_name, last_name, email, email2, title, custom_fields, record_number
         FROM hiring_managers
         WHERE id = $1`,
        [Number(hiring_manager_id)]
      );
      const profile = q.rows[0] || null;
      if (!profile) {
        return res.json({ success: true, profile: null });
      }

      const rawCustomFields = profile.custom_fields;
      const customFields =
        typeof rawCustomFields === "string"
          ? (() => {
              try {
                return JSON.parse(rawCustomFields);
              } catch {
                return {};
              }
            })()
          : rawCustomFields && typeof rawCustomFields === "object"
            ? rawCustomFields
            : {};

      const defs = await client.query(
        `SELECT field_name, field_label
         FROM custom_field_definitions
         WHERE entity_type = ANY($1::text[])`,
        [["hiring-managers", "hiring_managers", "hiringmanagers", "hiring-manager", "hiring_manager"]]
      );

      const normalize = (v) =>
        String(v || "")
          .trim()
          .toLowerCase()
          .replace(/[\s_-]+/g, "");

      const customFieldsByFieldName = {};
      const fieldLabelsByFieldName = {};
      const entries = Object.entries(customFields || {});

      for (const row of defs.rows || []) {
        const fieldName = String(row.field_name || "").trim();
        const fieldLabel = String(row.field_label || "").trim();
        if (!fieldName) continue;
        if (fieldLabel) {
          fieldLabelsByFieldName[fieldName] = fieldLabel;
        }

        const directByLabel = fieldLabel ? customFields[fieldLabel] : undefined;
        const directByFieldName = customFields[fieldName];
        const nFieldName = normalize(fieldName);
        const nFieldLabel = normalize(fieldLabel);
        const fallbackEntry = entries.find(([k]) => {
          const nk = normalize(k);
          return nk === nFieldName || (nFieldLabel && nk === nFieldLabel);
        });

        customFieldsByFieldName[fieldName] =
          directByLabel ?? directByFieldName ?? fallbackEntry?.[1] ?? null;
      }

      return res.json({
        success: true,
        profile: {
          ...profile,
          custom_fields: customFields,
          custom_fields_by_field_name: customFieldsByFieldName,
          field_labels_by_field_name: fieldLabelsByFieldName,
        },
      });
    } catch (error) {
      console.error("Error loading hiring manager profile:", error);
      return res.status(500).json({ success: false, message: "Failed to load profile" });
    } finally {
      client.release();
    }
  }

  async changePassword(req, res) {
    const { portal_account_id } = req.portalUser || {};
    const { newPassword } = req.body || {};
    if (!portal_account_id) return res.status(401).json({ success: false, message: "Unauthorized" });
    if (!newPassword || String(newPassword).trim().length < 8) {
      return res.status(400).json({ success: false, message: "New password must be at least 8 characters long." });
    }
    const hash = await bcrypt.hash(String(newPassword), 10);
    const client = await this.pool.connect();
    try {
      const result = await client.query(
        `UPDATE hiring_manager_portal_accounts
         SET password_hash = $1, must_reset_password = FALSE, updated_at = NOW()
         WHERE id = $2
         RETURNING id`,
        [hash, portal_account_id]
      );
      if (result.rowCount === 0) {
        return res.status(404).json({ success: false, message: "Portal account not found." });
      }
      return res.json({ success: true, message: "Password updated successfully." });
    } finally {
      client.release();
    }
  }

  async logout(req, res) {
    return res.json({ success: true, message: "Logged out" });
  }
}

module.exports = HiringManagerPortalAuthController;
