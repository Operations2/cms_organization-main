/**
 * Postgres DDL for Zoom Phone SMS webhook logging (threads + idempotent messages).
 */
let zoomSmsTablesReady = false;

async function ensureZoomSmsTables(pool, clientOverride = null) {
  if (zoomSmsTablesReady) return;
  const ownClient = clientOverride == null;
  const client = clientOverride || (await pool.connect());
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS zoom_sms_threads (
        id SERIAL PRIMARY KEY,
        session_id VARCHAR(128) NULL,
        conversation_id VARCHAR(512) NOT NULL,
        content TEXT NOT NULL DEFAULT '',
        last_message_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
        job_seeker_id INTEGER NOT NULL REFERENCES job_seekers(id) ON DELETE CASCADE,
        job_seeker_note_id INTEGER NULL REFERENCES job_seeker_notes(id) ON DELETE SET NULL
      )
    `);
    await client.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_zoom_sms_threads_session_id
      ON zoom_sms_threads (session_id) WHERE session_id IS NOT NULL
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_zoom_sms_threads_conversation_last
      ON zoom_sms_threads (conversation_id, last_message_at DESC)
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS zoom_sms_messages (
        id SERIAL PRIMARY KEY,
        message_id VARCHAR(256) NOT NULL,
        session_id VARCHAR(128) NULL,
        conversation_id VARCHAR(512) NOT NULL,
        direction VARCHAR(20) NOT NULL,
        content TEXT NOT NULL DEFAULT '',
        message_at TIMESTAMPTZ NOT NULL,
        job_seeker_id INTEGER NULL REFERENCES job_seekers(id) ON DELETE SET NULL,
        thread_id INTEGER NULL REFERENCES zoom_sms_threads(id) ON DELETE SET NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT uq_zoom_sms_messages_message_id UNIQUE (message_id)
      )
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_zoom_sms_messages_thread ON zoom_sms_messages (thread_id)
    `);

    zoomSmsTablesReady = true;
  } finally {
    if (ownClient) client.release();
  }
}

module.exports = { ensureZoomSmsTables };
