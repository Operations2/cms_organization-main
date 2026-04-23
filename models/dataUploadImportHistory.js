class DataUploadImportHistory {
  constructor(pool) {
    this.pool = pool;
  }

  async initTable() {
    const client = await this.pool.connect();
    try {
      await client.query(`
        CREATE TABLE IF NOT EXISTS data_upload_import_history (
          id SERIAL PRIMARY KEY,
          entity_type VARCHAR(100) NOT NULL,
          category_label VARCHAR(150) NOT NULL,
          file_name TEXT NOT NULL,
          total_rows INTEGER NOT NULL DEFAULT 0,
          succeeded INTEGER NOT NULL DEFAULT 0,
          failed INTEGER NOT NULL DEFAULT 0,
          duration_ms INTEGER NOT NULL DEFAULT 0,
          imported_by_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
          imported_by_name TEXT,
          first_row_number INTEGER,
          last_row_number INTEGER,
          first_row_data JSONB,
          last_row_data JSONB,
          imported_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
        )
      `);
      await client.query(`
        CREATE INDEX IF NOT EXISTS idx_data_upload_import_history_imported_at
        ON data_upload_import_history (imported_at DESC)
      `);
    } finally {
      client.release();
    }
  }

  async create(row) {
    const {
      entity_type,
      category_label,
      file_name,
      total_rows,
      succeeded,
      failed,
      duration_ms,
      imported_by_user_id,
      imported_by_name,
      first_row_number,
      last_row_number,
      first_row_data,
      last_row_data,
    } = row;

    const res = await this.pool.query(
      `INSERT INTO data_upload_import_history (
        entity_type, category_label, file_name, total_rows, succeeded, failed, duration_ms,
        imported_by_user_id, imported_by_name, first_row_number, last_row_number,
        first_row_data, last_row_data
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13::jsonb)
      RETURNING *`,
      [
        entity_type,
        category_label,
        file_name,
        total_rows,
        succeeded,
        failed,
        duration_ms,
        imported_by_user_id ?? null,
        imported_by_name ?? null,
        first_row_number ?? null,
        last_row_number ?? null,
        JSON.stringify(first_row_data ?? {}),
        JSON.stringify(last_row_data ?? {}),
      ]
    );
    return res.rows[0];
  }

  async list(limit = 100) {
    const lim = Math.min(Math.max(parseInt(String(limit), 10) || 100, 1), 500);
    const res = await this.pool.query(
      `SELECT id, entity_type, category_label, file_name, total_rows, succeeded, failed,
              duration_ms, imported_by_user_id, imported_by_name, imported_at
       FROM data_upload_import_history
       ORDER BY imported_at DESC
       LIMIT $1`,
      [lim]
    );
    return res.rows;
  }

  async getById(id) {
    const res = await this.pool.query(
      `SELECT * FROM data_upload_import_history WHERE id = $1`,
      [id]
    );
    return res.rows[0] || null;
  }

  async updateById(id, patch) {
    const allowed = [
      "entity_type",
      "category_label",
      "file_name",
      "total_rows",
      "succeeded",
      "failed",
      "duration_ms",
      "first_row_number",
      "last_row_number",
      "first_row_data",
      "last_row_data",
    ];
    const sets = [];
    const values = [];
    for (const key of allowed) {
      if (!(key in patch)) continue;
      if (key === "first_row_data" || key === "last_row_data") {
        values.push(JSON.stringify(patch[key] ?? {}));
        sets.push(`${key} = $${values.length}::jsonb`);
      } else {
        values.push(patch[key]);
        sets.push(`${key} = $${values.length}`);
      }
    }
    if (sets.length === 0) {
      return this.getById(id);
    }
    values.push(id);
    const res = await this.pool.query(
      `UPDATE data_upload_import_history
       SET ${sets.join(", ")}
       WHERE id = $${values.length}
       RETURNING *`,
      values
    );
    return res.rows[0] || null;
  }

  async deleteById(id) {
    const res = await this.pool.query(
      `DELETE FROM data_upload_import_history WHERE id = $1 RETURNING id`,
      [id]
    );
    return res.rowCount > 0;
  }
}

module.exports = DataUploadImportHistory;
