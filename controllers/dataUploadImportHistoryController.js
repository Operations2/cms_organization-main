const DataUploadImportHistory = require("../models/dataUploadImportHistory");

class DataUploadImportHistoryController {
  constructor(pool) {
    this.model = new DataUploadImportHistory(pool);
    this.initTables = this.initTables.bind(this);
    this.list = this.list.bind(this);
    this.getById = this.getById.bind(this);
    this.create = this.create.bind(this);
    this.update = this.update.bind(this);
    this.remove = this.remove.bind(this);
  }

  async initTables() {
    await this.model.initTable();
  }

  async list(req, res) {
    try {
      const limit = req.query.limit;
      const rows = await this.model.list(limit);
      return res.json({ success: true, items: rows });
    } catch (error) {
      console.error("Error listing data upload import history:", error);
      return res.status(500).json({
        success: false,
        message: "Failed to fetch import history",
        error: process.env.NODE_ENV === "production" ? undefined : error.message,
      });
    }
  }

  async getById(req, res) {
    try {
      const id = parseInt(req.params.id, 10);
      if (Number.isNaN(id)) {
        return res.status(400).json({ success: false, message: "Invalid id" });
      }
      const row = await this.model.getById(id);
      if (!row) {
        return res.status(404).json({ success: false, message: "History entry not found" });
      }
      return res.json({ success: true, item: row });
    } catch (error) {
      console.error("Error fetching data upload import history:", error);
      return res.status(500).json({
        success: false,
        message: "Failed to fetch import history entry",
        error: process.env.NODE_ENV === "production" ? undefined : error.message,
      });
    }
  }

  async create(req, res) {
    try {
      const userId = req.user?.id ?? null;
      const userEmail = req.user?.email ?? "";
      const imported_by_name =
        (req.body.imported_by_name && String(req.body.imported_by_name).trim()) ||
        userEmail ||
        `User #${userId}`;

      const {
        entity_type,
        category_label,
        file_name,
        total_rows = 0,
        succeeded = 0,
        failed = 0,
        duration_ms = 0,
        first_row_number,
        last_row_number,
        first_row_data,
        last_row_data,
      } = req.body;

      if (!entity_type || !String(entity_type).trim()) {
        return res.status(400).json({ success: false, message: "entity_type is required" });
      }
      if (!category_label || !String(category_label).trim()) {
        return res.status(400).json({ success: false, message: "category_label is required" });
      }
      if (!file_name || !String(file_name).trim()) {
        return res.status(400).json({ success: false, message: "file_name is required" });
      }

      const row = await this.model.create({
        entity_type: String(entity_type).trim(),
        category_label: String(category_label).trim(),
        file_name: String(file_name).trim(),
        total_rows: Number(total_rows) || 0,
        succeeded: Number(succeeded) || 0,
        failed: Number(failed) || 0,
        duration_ms: Math.max(0, Number(duration_ms) || 0),
        imported_by_user_id: userId,
        imported_by_name: String(imported_by_name).trim(),
        first_row_number: first_row_number != null ? Number(first_row_number) : null,
        last_row_number: last_row_number != null ? Number(last_row_number) : null,
        first_row_data: first_row_data && typeof first_row_data === "object" ? first_row_data : {},
        last_row_data: last_row_data && typeof last_row_data === "object" ? last_row_data : {},
      });

      return res.status(201).json({
        success: true,
        message: "Import history recorded",
        item: row,
      });
    } catch (error) {
      console.error("Error creating data upload import history:", error);
      return res.status(500).json({
        success: false,
        message: "Failed to record import history",
        error: process.env.NODE_ENV === "production" ? undefined : error.message,
      });
    }
  }

  async remove(req, res) {
    try {
      const id = parseInt(req.params.id, 10);
      if (Number.isNaN(id)) {
        return res.status(400).json({ success: false, message: "Invalid id" });
      }
      const ok = await this.model.deleteById(id);
      if (!ok) {
        return res.status(404).json({ success: false, message: "History entry not found" });
      }
      return res.json({ success: true, message: "Deleted" });
    } catch (error) {
      console.error("Error deleting data upload import history:", error);
      return res.status(500).json({
        success: false,
        message: "Failed to delete import history",
        error: process.env.NODE_ENV === "production" ? undefined : error.message,
      });
    }
  }

  async update(req, res) {
    try {
      const id = parseInt(req.params.id, 10);
      if (Number.isNaN(id)) {
        return res.status(400).json({ success: false, message: "Invalid id" });
      }
      const row = await this.model.updateById(id, req.body || {});
      if (!row) {
        return res.status(404).json({ success: false, message: "History entry not found" });
      }
      return res.json({ success: true, item: row });
    } catch (error) {
      console.error("Error updating data upload import history:", error);
      return res.status(500).json({
        success: false,
        message: "Failed to update import history",
        error: process.env.NODE_ENV === "production" ? undefined : error.message,
      });
    }
  }
}

module.exports = DataUploadImportHistoryController;
