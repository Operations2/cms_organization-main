/**
 * Postgres DDL for Zoom Phone SMS webhook logging (hiring manager threads + idempotent messages).
 * Parallel to zoomSmsTables.js; separate tables so the same Zoom message_id can exist for JS + HM pipelines.
 */
let zoomSmsHmTablesReady = false;

async function ensureZoomSmsHmTables(pool, clientOverride = null) {
  if (zoomSmsHmTablesReady) return;
  const ownClient = clientOverride == null;
  const client = clientOverride || (await pool.connect());
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS zoom_sms_hm_threads (
        id SERIAL PRIMARY KEY,
        session_id VARCHAR(128) NULL,
        conversation_id VARCHAR(512) NOT NULL,
        content TEXT NOT NULL DEFAULT '',
        last_message_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
        hiring_manager_id INTEGER NOT NULL REFERENCES hiring_managers(id) ON DELETE CASCADE,
        hiring_manager_note_id INTEGER NULL REFERENCES hiring_manager_notes(id) ON DELETE SET NULL
      )
    `);
    await client.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_zoom_sms_hm_threads_session_id
      ON zoom_sms_hm_threads (session_id) WHERE session_id IS NOT NULL
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_zoom_sms_hm_threads_conversation_last
      ON zoom_sms_hm_threads (conversation_id, last_message_at DESC)
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS zoom_sms_hm_messages (
        id SERIAL PRIMARY KEY,
        message_id VARCHAR(256) NOT NULL,
        session_id VARCHAR(128) NULL,
        conversation_id VARCHAR(512) NOT NULL,
        direction VARCHAR(20) NOT NULL,
        content TEXT NOT NULL DEFAULT '',
        message_at TIMESTAMPTZ NOT NULL,
        hiring_manager_id INTEGER NULL REFERENCES hiring_managers(id) ON DELETE SET NULL,
        thread_id INTEGER NULL REFERENCES zoom_sms_hm_threads(id) ON DELETE SET NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT uq_zoom_sms_hm_messages_message_id UNIQUE (message_id)
      )
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_zoom_sms_hm_messages_thread ON zoom_sms_hm_messages (thread_id)
    `);

    zoomSmsHmTablesReady = true;
  } finally {
    if (ownClient) client.release();
  }
}

module.exports = { ensureZoomSmsHmTables };
