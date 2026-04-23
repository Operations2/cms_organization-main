const bcrypt = require("bcryptjs");

class HiringManagerPortalAccount {
  constructor(pool) {
    this.pool = pool;
  }

  async initTable() {
    const client = await this.pool.connect();
    try {
      await client.query(`
        CREATE TABLE IF NOT EXISTS hiring_manager_portal_accounts (
          id SERIAL PRIMARY KEY,
          hiring_manager_id INTEGER NOT NULL UNIQUE REFERENCES hiring_managers(id) ON DELETE CASCADE,
          email VARCHAR(255) NOT NULL,
          password_hash TEXT NOT NULL,
          must_reset_password BOOLEAN NOT NULL DEFAULT TRUE,
          created_by INTEGER REFERENCES users(id),
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )
      `);
      await client.query(`
        CREATE INDEX IF NOT EXISTS idx_hiring_manager_portal_accounts_email
        ON hiring_manager_portal_accounts (email)
      `);
    } finally {
      client.release();
    }
  }

  async findByHiringManagerId(hiringManagerId) {
    const client = await this.pool.connect();
    try {
      const result = await client.query(
        `SELECT id, hiring_manager_id, email, password_hash, must_reset_password
         FROM hiring_manager_portal_accounts
         WHERE hiring_manager_id = $1
         LIMIT 1`,
        [Number(hiringManagerId)]
      );
      return result.rows[0] || null;
    } finally {
      client.release();
    }
  }

  async create({ hiring_manager_id, email, tempPassword, created_by = null }) {
    const hash = await bcrypt.hash(String(tempPassword), 10);
    const client = await this.pool.connect();
    try {
      const result = await client.query(
        `INSERT INTO hiring_manager_portal_accounts
         (hiring_manager_id, email, password_hash, must_reset_password, created_by)
         VALUES ($1, $2, $3, TRUE, $4)
         RETURNING id, hiring_manager_id, email, must_reset_password`,
        [Number(hiring_manager_id), String(email).trim(), hash, created_by]
      );
      return result.rows[0];
    } finally {
      client.release();
    }
  }

  async setPassword({ hiring_manager_id, newPassword, must_reset_password = true }) {
    const hash = await bcrypt.hash(String(newPassword), 10);
    const client = await this.pool.connect();
    try {
      const result = await client.query(
        `UPDATE hiring_manager_portal_accounts
         SET password_hash = $1,
             must_reset_password = $2,
             updated_at = NOW()
         WHERE hiring_manager_id = $3
         RETURNING id`,
        [hash, !!must_reset_password, Number(hiring_manager_id)]
      );
      return result.rowCount > 0;
    } finally {
      client.release();
    }
  }
}

module.exports = HiringManagerPortalAccount;
