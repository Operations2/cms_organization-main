/**
 * Session / conversation threading for Zoom SMS:
 * A) session_id match only if last_message_at within 10 minutes of this message (else archive old row).
 * B) Else latest thread for same conversation + job_seeker within 10 minutes of this message time.
 * C) Else create thread + job_seeker note, then link.
 *
 * Dependencies are injected from ZoomPhoneController (same pattern as call notes: controller-level
 * requires + shared `jobSeekerModel` instance).
 */
import type { Pool, PoolClient } from "pg";
import { buildConversationId, normalizePhone } from "../utils/phone";
import { formatSmsBracketTime } from "../utils/time";
import {
  attachmentDisplayName,
  type ParsedZoomSms,
} from "./sms";

/** Passed from `ZoomPhoneController` when handling SMS webhooks (mirrors `logCallNote` wiring). */
export interface ZoomSmsWebhookDeps {
  jobSeekerModel: {
    initTable(): Promise<boolean | void>;
    addNoteAndUpdateContact(
      jobSeekerId: number,
      text: string,
      userId: number | null,
      noteType: string,
      action: string | null,
      aboutReferences: unknown,
      clientOverride?: PoolClient | null
    ): Promise<{ id: number }>;
    updateNoteText(
      noteId: number,
      jobSeekerId: number,
      text: string,
      clientOverride?: PoolClient | null
    ): Promise<{ id: number } | null>;
  };
  ensureZoomSmsTables: (
    pool: Pool,
    clientOverride?: PoolClient | null
  ) => Promise<void>;
  findJobSeekerIdByPhoneForSms: (
    pool: Pool,
    number: string | null | undefined
  ) => Promise<number | null>;
  findUserIdByPhoneForSms: (
    pool: Pool,
    number: string
  ) => Promise<number | null>;
}

function buildAppendBlock(parsed: ParsedZoomSms): string {
  const t = formatSmsBracketTime(parsed.timestamp);
  const dirLabel = parsed.direction === "incoming" ? "Incoming" : "Outgoing";
  let block = `[${t}] ${dirLabel}: ${parsed.message || "(no text)"}`;
  for (const att of parsed.attachments || []) {
    block += `\n[Attachment: ${attachmentDisplayName(att)}]`;
  }
  return block;
}

/** Phones to match a CMS user for note attribution (Zoom line ≈ users.phone / phone2). */
function phonesForUserAttribution(parsed: ParsedZoomSms): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (raw: string | null | undefined) => {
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

async function resolveActingUserId(
  pool: Pool,
  parsed: ParsedZoomSms,
  deps: ZoomSmsWebhookDeps
): Promise<number | null> {
  for (const raw of phonesForUserAttribution(parsed)) {
    const uid = await deps.findUserIdByPhoneForSms(pool, raw);
    if (uid != null) return uid;
  }
  return null;
}

function buildZoomSmsAboutRef(
  parsed: ParsedZoomSms,
  conversationId: string
): Record<string, unknown> {
  const refId = parsed.sessionId || parsed.messageId || conversationId;
  return {
    type: "zoom_sms",
    id: refId,
    conversationId,
    sessionId: parsed.sessionId,
    messageId: parsed.messageId,
  };
}

async function resolveJobSeekerId(
  pool: Pool,
  parsed: ParsedZoomSms,
  deps: ZoomSmsWebhookDeps
): Promise<number | null> {
  const tried = new Set<string>();
  const candidates: string[] = [];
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

function isPgUniqueViolation(e: unknown): boolean {
  return Boolean(e && typeof e === "object" && "code" in e && (e as { code: string }).code === "23505");
}

/** Max gap between a thread's last SMS and this message to stay in the same session note. */
const SAME_SESSION_MAX_MS = 10 * 60 * 1000;

/**
 * True if this message should append to the thread (same burst). Allows slightly out-of-order
 * delivery (negative delta) by still appending.
 */
function shouldAppendToThread(messageAt: Date, lastMessageAt: Date): boolean {
  const delta = messageAt.getTime() - lastMessageAt.getTime();
  if (delta < 0) return true;
  return delta <= SAME_SESSION_MAX_MS;
}

/** Free Zoom's session_id for a new row (unique index) after we split by time. */
function archivedSessionIdForThread(zoomSessionId: string, threadId: number): string {
  const marker = `:split:${threadId}`;
  const maxLen = 128;
  if (zoomSessionId.length + marker.length <= maxLen) {
    return zoomSessionId + marker;
  }
  return `zms-split-${threadId}`.slice(0, maxLen);
}

export async function processParsedSms(
  pool: Pool,
  parsed: ParsedZoomSms,
  deps: ZoomSmsWebhookDeps
): Promise<{ duplicate: boolean; skippedNoMatch: boolean; threadId: number | null }> {
  const conversationId = buildConversationId(parsed.from, parsed.toMembers);
  if (!conversationId || !parsed.messageId) {
    return { duplicate: false, skippedNoMatch: true, threadId: null };
  }

  await deps.ensureZoomSmsTables(pool);

  const appendBlock = buildAppendBlock(parsed);
  const messageAt = parsed.timestamp ? new Date(parsed.timestamp) : new Date();
  const header = "SMS Log";
  const initialBody = `${header}\n${appendBlock}`;

  const jobSeekerId = await resolveJobSeekerId(pool, parsed, deps);
  const actingUserId = await resolveActingUserId(pool, parsed, deps);
  const aboutRef = buildZoomSmsAboutRef(parsed, conversationId);
  const { jobSeekerModel } = deps;
  await jobSeekerModel.initTable();

  const ins = await pool.query(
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
    return { duplicate: true, skippedNoMatch: false, threadId: null };
  }

  const messageRowId = ins.rows[0].id as number;

  await pool.query(`UPDATE zoom_sms_messages SET job_seeker_id = $1 WHERE id = $2`, [
    jobSeekerId,
    messageRowId,
  ]);

  if (jobSeekerId == null) {
    return { duplicate: false, skippedNoMatch: true, threadId: null };
  }

  const jsId = jobSeekerId;

  let threadId: number | null = null;
  let noteId: number | null = null;
  let existingContent = "";

  if (parsed.sessionId) {
    const s = await pool.query(
      `SELECT id, content, job_seeker_note_id, last_message_at FROM zoom_sms_threads
       WHERE session_id = $1 AND job_seeker_id = $2 LIMIT 1`,
      [parsed.sessionId, jsId]
    );
    if (s.rows[0]) {
      const lastAt = new Date(s.rows[0].last_message_at as string | Date);
      if (shouldAppendToThread(messageAt, lastAt)) {
        threadId = s.rows[0].id as number;
        noteId = (s.rows[0].job_seeker_note_id as number) || null;
        existingContent = String(s.rows[0].content || "");
      } else {
        await pool.query(`UPDATE zoom_sms_threads SET session_id = $1 WHERE id = $2`, [
          archivedSessionIdForThread(parsed.sessionId, s.rows[0].id as number),
          s.rows[0].id,
        ]);
      }
    }
  }

  if (threadId == null) {
    const r = await pool.query(
      `SELECT id, content, job_seeker_note_id, last_message_at FROM zoom_sms_threads
       WHERE conversation_id = $1 AND job_seeker_id = $2
         AND last_message_at >= ($3::timestamptz - INTERVAL '10 minutes')
       ORDER BY last_message_at DESC
       LIMIT 1`,
      [conversationId, jsId, messageAt]
    );
    if (r.rows[0]) {
      const convLastAt = new Date(r.rows[0].last_message_at as string | Date);
      if (shouldAppendToThread(messageAt, convLastAt)) {
        threadId = r.rows[0].id as number;
        noteId = (r.rows[0].job_seeker_note_id as number) || null;
        existingContent = String(r.rows[0].content || "");
      }
    }
  }

  async function persistAppend(tid: number, nId: number | null, prior: string): Promise<void> {
    const newContent = prior ? `${prior}\n${appendBlock}` : appendBlock;
    await pool.query(
      `UPDATE zoom_sms_threads SET content = $1, last_message_at = $2 WHERE id = $3`,
      [newContent, messageAt, tid]
    );
    if (nId != null) {
      await jobSeekerModel.updateNoteText(nId, jsId, newContent);
    }
  }

  if (threadId != null) {
    await persistAppend(threadId, noteId, existingContent);
  } else {
    if (parsed.sessionId) {
      try {
        const th = await pool.query(
          `INSERT INTO zoom_sms_threads (session_id, conversation_id, content, last_message_at, job_seeker_id, job_seeker_note_id)
           VALUES ($1, $2, $3, $4, $5, NULL)
           RETURNING id`,
          [parsed.sessionId, conversationId, initialBody, messageAt, jsId]
        );
        threadId = th.rows[0].id as number;
      } catch (e: unknown) {
        if (!isPgUniqueViolation(e) || !parsed.sessionId) throw e;
        const s = await pool.query(
          `SELECT id, content, job_seeker_note_id, job_seeker_id, last_message_at FROM zoom_sms_threads WHERE session_id = $1 LIMIT 1`,
          [parsed.sessionId]
        );
        const row = s.rows[0];
        if (!row || Number(row.job_seeker_id) !== jsId) throw e;
        const lastAt = new Date(row.last_message_at as string | Date);
        if (shouldAppendToThread(messageAt, lastAt)) {
          threadId = row.id as number;
          noteId = (row.job_seeker_note_id as number) || null;
          existingContent = String(row.content || "");
          await persistAppend(threadId, noteId, existingContent);
          await pool.query(`UPDATE zoom_sms_messages SET thread_id = $1 WHERE id = $2`, [
            threadId,
            messageRowId,
          ]);
          return { duplicate: false, skippedNoMatch: false, threadId };
        }
        await pool.query(`UPDATE zoom_sms_threads SET session_id = $1 WHERE id = $2`, [
          archivedSessionIdForThread(parsed.sessionId, row.id as number),
          row.id,
        ]);
        const th2 = await pool.query(
          `INSERT INTO zoom_sms_threads (session_id, conversation_id, content, last_message_at, job_seeker_id, job_seeker_note_id)
           VALUES ($1, $2, $3, $4, $5, NULL)
           RETURNING id`,
          [parsed.sessionId, conversationId, initialBody, messageAt, jsId]
        );
        threadId = th2.rows[0].id as number;
      }

      const note = await jobSeekerModel.addNoteAndUpdateContact(
        jsId,
        initialBody,
        actingUserId,
        "call",
        "Zoom SMS",
        [aboutRef]
      );
      noteId = note.id;
      await pool.query(`UPDATE zoom_sms_threads SET job_seeker_note_id = $1 WHERE id = $2`, [
        noteId,
        threadId,
      ]);
    } else {
      const note = await jobSeekerModel.addNoteAndUpdateContact(
        jsId,
        initialBody,
        actingUserId,
        "call",
        "Zoom SMS",
        [aboutRef]
      );
      noteId = note.id;
      const th = await pool.query(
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
      threadId = th.rows[0].id as number;
    }
  }

  await pool.query(`UPDATE zoom_sms_messages SET thread_id = $1 WHERE id = $2`, [
    threadId,
    messageRowId,
  ]);

  return { duplicate: false, skippedNoMatch: false, threadId };
}
