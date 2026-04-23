/**
 * PendingHmCall model — tracks click-to-call sessions for Hiring Managers.
 * Separate table from pending_calls (which is FK-constrained to job_seekers).
 * Table: pending_hm_calls
 */

let tableInitialized = false;

class PendingHmCall {
    constructor(pool) {
        this.pool = pool;
    }

    async initTable() {
        if (tableInitialized) return;
        let client;
        try {
            client = await this.pool.connect();
            await client.query(`
        CREATE TABLE IF NOT EXISTS pending_hm_calls (
          id SERIAL PRIMARY KEY,
          hiring_manager_id INTEGER NOT NULL REFERENCES hiring_managers(id) ON DELETE CASCADE,
          phone_number VARCHAR(50) NOT NULL,
          target_e164 VARCHAR(50),
          target_ext VARCHAR(20),
          field_name VARCHAR(100),
          recruiter_user_id INTEGER REFERENCES users(id),
          status VARCHAR(50) NOT NULL DEFAULT 'initiated',
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )
      `);
            await client.query(`
        CREATE INDEX IF NOT EXISTS idx_pending_hm_calls_phone ON pending_hm_calls(phone_number)
      `);
            await client.query(`
        CREATE INDEX IF NOT EXISTS idx_pending_hm_calls_created_at ON pending_hm_calls(created_at DESC)
      `);
            tableInitialized = true;
            console.log('✅ pending_hm_calls table initialized');
        } catch (error) {
            console.error('Error initializing pending_hm_calls table:', error);
            throw error;
        } finally {
            if (client) client.release();
        }
    }

    async create(data) {
        const client = await this.pool.connect();
        try {
            await this.initTable();
            const result = await client.query(
                `INSERT INTO pending_hm_calls
           (hiring_manager_id, phone_number, target_e164, target_ext, field_name, recruiter_user_id, status)
         VALUES ($1, $2, $3, $4, $5, $6, 'initiated')
         RETURNING *`,
                [
                    data.hiringManagerId,
                    data.phoneNumber,
                    data.targetE164 || null,
                    data.targetExt || null,
                    data.fieldName || null,
                    data.recruiterUserId || null,
                ]
            );
            return result.rows[0];
        } finally {
            client.release();
        }
    }

    async findLatestByPhoneNumber(phoneNumber) {
        if (!phoneNumber) return null;
        const client = await this.pool.connect();
        try {
            const digits = String(phoneNumber).replace(/[^\d]/g, '');
            const last10 = digits.length >= 10 ? digits.slice(-10) : digits;
            if (!last10) return null;

            const result = await client.query(
                `SELECT * FROM pending_hm_calls
         WHERE status = 'initiated'
           AND RIGHT(regexp_replace(COALESCE(phone_number, ''), '\\D', '', 'g'), 10) = $1
         ORDER BY created_at DESC
         LIMIT 1`,
                [last10]
            );
            return result.rows[0] || null;
        } finally {
            client.release();
        }
    }

    async markCompleted(id) {
        const client = await this.pool.connect();
        try {
            await client.query(
                `UPDATE pending_hm_calls SET status = 'completed' WHERE id = $1`,
                [id]
            );
        } finally {
            client.release();
        }
    }
}

module.exports = PendingHmCall;
