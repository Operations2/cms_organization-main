/**
 * Session / conversation threading for Zoom SMS (hiring managers):
 * Same rules as notes.js for job seekers — session_id / conversation_id + 10-minute windows,
 * FOR UPDATE on thread rows, idempotent messages.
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

async function resolveHiringManagerId(pool, parsed, deps) {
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
    const id = await deps.findHiringManagerIdByPhoneForSms(pool, raw);
    if (id != null) return id;
  }
  return null;
}

const SAME_SESSION_MAX_MS = 10 * 60 * 1000;

function shouldAppendToThread(messageAt, lastMessageAt) {
  const delta = messageAt.getTime() - lastMessageAt.getTime();
  if (delta < 0) return true;
  return delta <= SAME_SESSION_MAX_MS;
}

function isPgUniqueViolation(e) {
  return Boolean(e && typeof e === "object" && "code" in e && e.code === "23505");
}

function archivedSessionIdForThread(zoomSessionId, threadId) {
  const marker = `:split:${threadId}`;
  const maxLen = 128;
  if (zoomSessionId.length + marker.length <= maxLen) {
    return zoomSessionId + marker;
  }
  return `zms-hm-split-${threadId}`.slice(0, maxLen);
}

async function processParsedSmsHm(pool, parsed, deps) {
  const conversationId = buildConversationId(parsed.from, parsed.toMembers);
  if (!conversationId || !parsed.messageId) {
    return { duplicate: false, skippedNoMatch: true, threadId: null };
  }

  const { hiringManagerModel } = deps;
  await hiringManagerModel.initTable();
  await deps.ensureZoomSmsHmTables(pool);

  const appendBlock = buildAppendBlock(parsed);
  const messageAt = parsed.timestamp ? new Date(parsed.timestamp) : new Date();
  const header = "SMS Log";
  const initialBody = `${header}\n${appendBlock}`;

  const hiringManagerId = await resolveHiringManagerId(pool, parsed, deps);
  const actingUserId = await resolveActingUserId(pool, parsed, deps);
  const aboutRef = buildZoomSmsAboutRef(parsed, conversationId);

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const ins = await client.query(
      `INSERT INTO zoom_sms_hm_messages (message_id, session_id, conversation_id, direction, content, message_at, hiring_manager_id, thread_id)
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
      await client.query("COMMIT");
      return { duplicate: true, skippedNoMatch: false, threadId: null };
    }

    const messageRowId = ins.rows[0].id;

    if (hiringManagerId == null) {
      await client.query(`UPDATE zoom_sms_hm_messages SET hiring_manager_id = NULL WHERE id = $1`, [messageRowId]);
      await client.query("COMMIT");
      return { duplicate: false, skippedNoMatch: true, threadId: null };
    }

    await client.query(`UPDATE zoom_sms_hm_messages SET hiring_manager_id = $1 WHERE id = $2`, [
      hiringManagerId,
      messageRowId,
    ]);

    const hmId = hiringManagerId;

    let threadId = null;
    let noteId = null;
    let existingContent = "";

    if (parsed.sessionId) {
      const s = await client.query(
        `SELECT id, content, hiring_manager_note_id, last_message_at FROM zoom_sms_hm_threads
         WHERE session_id = $1 AND hiring_manager_id = $2
         LIMIT 1 FOR UPDATE`,
        [parsed.sessionId, hmId]
      );
      if (s.rows[0]) {
        const lastAt = new Date(s.rows[0].last_message_at);
        if (shouldAppendToThread(messageAt, lastAt)) {
          threadId = s.rows[0].id;
          noteId = s.rows[0].hiring_manager_note_id || null;
          existingContent = String(s.rows[0].content || "");
        } else {
          await client.query(`UPDATE zoom_sms_hm_threads SET session_id = $1 WHERE id = $2`, [
            archivedSessionIdForThread(parsed.sessionId, s.rows[0].id),
            s.rows[0].id,
          ]);
        }
      }
    }

    if (threadId == null) {
      const r = await client.query(
        `SELECT id, content, hiring_manager_note_id, last_message_at FROM zoom_sms_hm_threads
         WHERE conversation_id = $1 AND hiring_manager_id = $2
           AND last_message_at >= ($3::timestamptz - INTERVAL '10 minutes')
         ORDER BY last_message_at DESC
         LIMIT 1 FOR UPDATE`,
        [conversationId, hmId, messageAt]
      );
      if (r.rows[0]) {
        const convLastAt = new Date(r.rows[0].last_message_at);
        if (shouldAppendToThread(messageAt, convLastAt)) {
          threadId = r.rows[0].id;
          noteId = r.rows[0].hiring_manager_note_id || null;
          existingContent = String(r.rows[0].content || "");
        }
      }
    }

    if (threadId != null) {
      const newContent = existingContent ? `${existingContent}\n${appendBlock}` : initialBody;
      await client.query(
        `UPDATE zoom_sms_hm_threads SET content = $1, last_message_at = $2 WHERE id = $3`,
        [newContent, messageAt, threadId]
      );

      if (noteId != null) {
        await hiringManagerModel.updateNoteText(noteId, hmId, newContent, client);
      } else {
        console.warn(`[Zoom SMS HM] Thread ${threadId} found without noteId. Creating note now.`);
        const note = await hiringManagerModel.addNote(
          hmId,
          newContent,
          actingUserId,
          "Zoom SMS",
          [aboutRef],
          messageAt.toISOString().split("T")[0],
          client
        );
        noteId = note.id;
        await client.query(`UPDATE zoom_sms_hm_threads SET hiring_manager_note_id = $1 WHERE id = $2`, [
          noteId,
          threadId,
        ]);
      }
    } else {
      let th = null;
      try {
        th = await client.query(
          `INSERT INTO zoom_sms_hm_threads (session_id, conversation_id, content, last_message_at, hiring_manager_id, hiring_manager_note_id)
           VALUES ($1, $2, $3, $4, $5, NULL)
           RETURNING id`,
          [parsed.sessionId, conversationId, initialBody, messageAt, hmId]
        );
      } catch (insertErr) {
        if (!isPgUniqueViolation(insertErr) || !parsed.sessionId) {
          throw insertErr;
        }
      }

      if (th?.rows?.[0]) {
        threadId = th.rows[0].id;
        const note = await hiringManagerModel.addNote(
          hmId,
          initialBody,
          actingUserId,
          "Zoom SMS",
          [aboutRef],
          messageAt.toISOString().split("T")[0],
          client
        );
        noteId = note.id;
        await client.query(
          `UPDATE zoom_sms_hm_threads SET hiring_manager_note_id = $1 WHERE id = $2`,
          [noteId, threadId]
        );
      } else {
        // Another concurrent webhook created this session thread first; append to it.
        const existingThread = await client.query(
          `SELECT id, content, hiring_manager_note_id
           FROM zoom_sms_hm_threads
           WHERE session_id = $1 AND hiring_manager_id = $2
           LIMIT 1 FOR UPDATE`,
          [parsed.sessionId, hmId]
        );
        if (!existingThread.rows[0]) {
          throw new Error("[Zoom SMS HM] Thread upsert conflict but existing thread not found");
        }
        threadId = existingThread.rows[0].id;
        noteId = existingThread.rows[0].hiring_manager_note_id || null;
        existingContent = String(existingThread.rows[0].content || "");

        const newContent = existingContent ? `${existingContent}\n${appendBlock}` : initialBody;
        await client.query(
          `UPDATE zoom_sms_hm_threads SET content = $1, last_message_at = $2 WHERE id = $3`,
          [newContent, messageAt, threadId]
        );

        if (noteId != null) {
          await hiringManagerModel.updateNoteText(noteId, hmId, newContent, client);
        } else {
          const note = await hiringManagerModel.addNote(
            hmId,
            newContent,
            actingUserId,
            "Zoom SMS",
            [aboutRef],
            messageAt.toISOString().split("T")[0],
            client
          );
          noteId = note.id;
          await client.query(
            `UPDATE zoom_sms_hm_threads SET hiring_manager_note_id = $1 WHERE id = $2`,
            [noteId, threadId]
          );
        }
      }
    }

    await client.query(`UPDATE zoom_sms_hm_messages SET thread_id = $1 WHERE id = $2`, [
      threadId,
      messageRowId,
    ]);

    await client.query("COMMIT");
    return { duplicate: false, skippedNoMatch: false, threadId };
  } catch (err) {
    try {
      await client.query("ROLLBACK");
    } catch (rbErr) {
      /* ignore */
    }
    console.error("[Zoom SMS HM] processParsedSmsHm error:", err);
    throw err;
  } finally {
    client.release();
  }
}

module.exports = { processParsedSmsHm };
