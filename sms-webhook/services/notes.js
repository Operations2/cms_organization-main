/**
 * Session / conversation threading for Zoom SMS:
 * A) session_id match only if last_message_at within 10 minutes of this message (else archive old row).
 * B) Else latest thread for same conversation + job_seeker within 10 minutes of this message time.
 * C) Else create thread + job_seeker note, then link.
 */
const { buildConversationId, normalizePhone } = require("../utils/phone");
const { formatSmsBracketTime } = require("../utils/time");
const { attachmentDisplayName } = require("./sms");

function buildAppendBlock(parsed) {
  const t = formatSmsBracketTime(parsed.timestamp);
  const dirLabel = parsed.direction === "incoming" ? "Incoming" : "Outgoing";
  let block = `[${t}] ${dirLabel}: ${parsed.message || "(no text)"}`;
  for (const att of parsed.attachments || []) {
    block += `\n[Attachment: ${attachmentDisplayName(att)}]`;
  }
  return block;
}

/** Phones to match a CMS user for note attribution (Zoom line ≈ users.phone / phone2). */
function phonesForUserAttribution(parsed) {
  const out = [];
  const seen = new Set();
  const add = (raw) => {
    if (!raw) return;
    const k = normalizePhone(raw) || String(raw);
    if (seen.has(k)) return;
    seen.add(k);
    out.push(String(raw));
  };
  if (parsed.direction === "outgoing") {
    add(parsed.from);
    for (const m of parsed.toMembers || []) add(m?.phone_number || undefined);
  } else {
    for (const m of parsed.toMembers || []) add(m?.phone_number || undefined);
    if (out.length === 0) add(parsed.from);
  }
  return out;
}

async function resolveActingUserId(pool, parsed, deps) {
  for (const raw of phonesForUserAttribution(parsed)) {
    const uid = await deps.findUserIdByPhoneForSms(pool, raw);
    if (uid != null) return uid;
  }
  return null;
}

function buildZoomSmsAboutRef(parsed, conversationId) {
  const refId = parsed.sessionId || parsed.messageId || conversationId;
  return {
    type: "zoom_sms",
    id: refId,
    conversationId,
    sessionId: parsed.sessionId,
    messageId: parsed.messageId,
  };
}

async function resolveJobSeekerId(pool, parsed, deps) {
  const tried = new Set();
  const candidates = [];
  if (parsed.from) candidates.push(parsed.from);
  for (const m of parsed.toMembers || []) {
    if (m?.phone_number) candidates.push(String(m.phone_number));
  }
  for (const raw of candidates) {
    const n = normalizePhone(raw);
    const key = n || raw;
    if (tried.has(key)) continue;
    tried.add(key);
    const id = await deps.findJobSeekerIdByPhoneForSms(pool, raw);
    if (id != null) return id;
  }
  return null;
}

function isPgUniqueViolation(e) {
  return Boolean(e && typeof e === "object" && "code" in e && e.code === "23505");
}

/** Max gap between a thread's last SMS and this message to stay in the same session note. */
const SAME_SESSION_MAX_MS = 10 * 60 * 1000;

/**
 * True if this message should append to the thread (same burst). Allows slightly out-of-order
 * delivery (negative delta) by still appending.
 */
function shouldAppendToThread(messageAt, lastMessageAt) {
  const delta = messageAt.getTime() - lastMessageAt.getTime();
  if (delta < 0) return true;
  return delta <= SAME_SESSION_MAX_MS;
}

/** Free Zoom's session_id for a new row (unique index) after we split by time. */
function archivedSessionIdForThread(zoomSessionId, threadId) {
  const marker = `:split:${threadId}`;
  const maxLen = 128;
  if (zoomSessionId.length + marker.length <= maxLen) {
    return zoomSessionId + marker;
  }
  return `zms-split-${threadId}`.slice(0, maxLen);
}

async function processParsedSms(pool, parsed, deps) {
  const conversationId = buildConversationId(parsed.from, parsed.toMembers);
  if (!conversationId || !parsed.messageId) {
    return { duplicate: false, skippedNoMatch: true, threadId: null };
  }

  await deps.ensureZoomSmsTables(pool);

  const appendBlock = buildAppendBlock(parsed);
  const messageAt = parsed.timestamp ? new Date(parsed.timestamp) : new Date();
  const header = "SMS Log";
  const initialBody = `${header}\n${appendBlock}`;

  // Pool deadlocks on serverless (max 1): findJobSeekerId / findUserId / initTable call pool.connect().
  // Run them before we check out the transaction client. Also ensureZoomSmsTables must not release a borrowed client.
  const jobSeekerId = await resolveJobSeekerId(pool, parsed, deps);
  const actingUserId = await resolveActingUserId(pool, parsed, deps);
  const aboutRef = buildZoomSmsAboutRef(parsed, conversationId);
  const { jobSeekerModel } = deps;
  await jobSeekerModel.initTable();

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const ins = await client.query(
      `INSERT INTO zoom_sms_messages (message_id, session_id, conversation_id, direction, content, message_at, job_seeker_id, thread_id)
       VALUES ($1, $2, $3, $4, $5, $6, NULL, NULL)
       ON CONFLICT (message_id) DO NOTHING
       RETURNING id`,
      [
        parsed.messageId,
        parsed.sessionId,
        conversationId,
        parsed.direction,
        parsed.message,
        messageAt,
      ]
    );

    if (!ins.rows[0]) {
      await client.query('COMMIT');
      return { duplicate: true, skippedNoMatch: false, threadId: null };
    }

    const messageRowId = ins.rows[0].id;

    if (jobSeekerId == null) {
      await client.query(`UPDATE zoom_sms_messages SET job_seeker_id = NULL WHERE id = $1`, [messageRowId]);
      await client.query('COMMIT');
      return { duplicate: false, skippedNoMatch: true, threadId: null };
    }

    await client.query(`UPDATE zoom_sms_messages SET job_seeker_id = $1 WHERE id = $2`, [
      jobSeekerId,
      messageRowId,
    ]);

    const jsId = jobSeekerId;

    let threadId = null;
    let noteId = null;
    let existingContent = "";

    // 4. Thread resolution with FOR UPDATE lock to prevent race conditions
    if (parsed.sessionId) {
      const s = await client.query(
        `SELECT id, content, job_seeker_note_id, last_message_at FROM zoom_sms_threads
         WHERE session_id = $1 AND job_seeker_id = $2
         LIMIT 1 FOR UPDATE`,
        [parsed.sessionId, jsId]
      );
      if (s.rows[0]) {
        const lastAt = new Date(s.rows[0].last_message_at);
        if (shouldAppendToThread(messageAt, lastAt)) {
          threadId = s.rows[0].id;
          noteId = s.rows[0].job_seeker_note_id || null;
          existingContent = String(s.rows[0].content || "");
        } else {
          // Archive old session_id to allow new row
          await client.query(`UPDATE zoom_sms_threads SET session_id = $1 WHERE id = $2`, [
            archivedSessionIdForThread(parsed.sessionId, s.rows[0].id),
            s.rows[0].id,
          ]);
        }
      }
    }

    if (threadId == null) {
      const r = await client.query(
        `SELECT id, content, job_seeker_note_id, last_message_at FROM zoom_sms_threads
         WHERE conversation_id = $1 AND job_seeker_id = $2
           AND last_message_at >= ($3::timestamptz - INTERVAL '10 minutes')
         ORDER BY last_message_at DESC
         LIMIT 1 FOR UPDATE`,
        [conversationId, jsId, messageAt]
      );
      if (r.rows[0]) {
        const convLastAt = new Date(r.rows[0].last_message_at);
        if (shouldAppendToThread(messageAt, convLastAt)) {
          threadId = r.rows[0].id;
          noteId = r.rows[0].job_seeker_note_id || null;
          existingContent = String(r.rows[0].content || "");
        }
      }
    }

    // 5. Atomic Update/Create
    if (threadId != null) {
      // Append to existing thread
      const newContent = existingContent ? `${existingContent}\n${appendBlock}` : initialBody;
      await client.query(
        `UPDATE zoom_sms_threads SET content = $1, last_message_at = $2 WHERE id = $3`,
        [newContent, messageAt, threadId]
      );

      if (noteId != null) {
        await jobSeekerModel.updateNoteText(noteId, jsId, newContent, client);
      } else {
        // RACE: Thread exists but no noteId yet. Create note and link it.
        console.warn(`[Zoom SMS] Thread ${threadId} found without noteId. Creating note now.`);
        const note = await jobSeekerModel.addNoteAndUpdateContact(
          jsId,
          newContent,
          actingUserId,
          "call",
          "Zoom SMS",
          [aboutRef],
          client,
          messageAt.toISOString().split('T')[0]
        );
        noteId = note.id;
        await client.query(`UPDATE zoom_sms_threads SET job_seeker_note_id = $1 WHERE id = $2`, [
          noteId,
          threadId,
        ]);
      }
    } else {
      // Create NEW thread and NEW note
      const note = await jobSeekerModel.addNoteAndUpdateContact(
        jsId,
        initialBody,
        actingUserId,
        "call",
        "Zoom SMS",
        [aboutRef],
        client,
        messageAt.toISOString().split('T')[0]
      );
      noteId = note.id;

      const th = await client.query(
        `INSERT INTO zoom_sms_threads (session_id, conversation_id, content, last_message_at, job_seeker_id, job_seeker_note_id)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING id`,
        [
          parsed.sessionId,
          conversationId,
          initialBody,
          messageAt,
          jsId,
          noteId,
        ]
      );
      threadId = th.rows[0].id;
    }

    await client.query(`UPDATE zoom_sms_messages SET thread_id = $1 WHERE id = $2`, [
      threadId,
      messageRowId,
    ]);

    await client.query('COMMIT');
    return { duplicate: false, skippedNoMatch: false, threadId };
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (rbErr) { /* ignore */ }
    console.error("[Zoom SMS] processParsedSms error:", err);
    throw err;
  } finally {
    client.release();
  }
}

module.exports = { processParsedSms };
