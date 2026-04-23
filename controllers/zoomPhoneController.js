const JobSeeker = require("../models/jobseeker");
const HiringManager = require("../models/hiringManager"); const User = require("../models/user");
const PendingCall = require("../models/PendingCall");
const PendingHmCall = require("../models/PendingHmCall");
const CustomFieldDefinition = require("../models/customFieldDefinition");
const crypto = require("crypto");
const { verifyWebhookSignature } = require("../services/zoomService");
const { ensureZoomSmsTables } = require("../services/zoomSmsTables");
const { ensureZoomSmsHmTables } = require("../services/zoomSmsHmTables");
const { findHiringManagerIdByPhoneForSms } = require("../services/zoomSmsHiringManagerLookup");
const { findUserIdByPhoneForSms } = require("../services/zoomSmsUserLookup");

// Phone field names for job seekers — Field_11 is primary, Field_12 and Field_13 are additional
const JS_PHONE_FIELD_NAMES = ["Field_11", "Field_12", "Field_13"];
const JS_ENTITY_TYPE = "job-seekers";

// Phone field for hiring managers
const HM_PRIMARY_PHONE_FIELD_NAME = "Field_11";
const HM_ENTITY_TYPE = "hiring-managers";

let zoomWebhookDedupTableReady = false;

class ZoomPhoneController {
  constructor(pool) {
    this.pool = pool;
    this.jobSeekerModel = new JobSeeker(pool);
    this.hiringManagerModel = new HiringManager(pool);
    this.userModel = new User(pool);
    this.pendingCallModel = new PendingCall(pool);
    this.pendingHmCallModel = new PendingHmCall(pool);
    this.customFieldModel = new CustomFieldDefinition(pool);

    this.startCall = this.startCall.bind(this);
    this.handleWebhook = this.handleWebhook.bind(this);
    this.isCallAlreadyLogged = this.isCallAlreadyLogged.bind(this);
  }

  normalizePhone(number) {
    if (!number) return null;
    let n = String(number).trim().replace(/[^\d+]/g, "");
    if (!n) return null;
    if (!n.startsWith("+") && /^[0-9]+$/.test(n) && n.length >= 10) {
      const defaultCountry = process.env.DEFAULT_PHONE_COUNTRY_CODE || "1";
      n = `+${defaultCountry}${n}`;
    }
    return n;
  }

  async isCallAlreadyLogged(callId) {
    if (!callId) return false;
    const client = await this.pool.connect();
    try {
      // Check job_seeker_notes for this callId in about_references JSONB array
      const jsResult = await client.query(
        "SELECT id FROM job_seeker_notes WHERE about_references @> $1::jsonb",
        [JSON.stringify([{ id: callId }])]
      );
      if (jsResult.rows.length > 0) return true;

      // Check hiring_manager_notes for this callId in about_references JSONB array
      const hmResult = await client.query(
        "SELECT id FROM hiring_manager_notes WHERE about_references @> $1::jsonb",
        [JSON.stringify([{ id: callId }])]
      );
      if (hmResult.rows.length > 0) return true;

      return false;
    } catch (error) {
      console.error("[Zoom Webhook] Error checking if call is already logged:", error);
      return false;
    } finally {
      client.release();
    }
  }

  /**
   * Zoom often sends several HTTP webhooks for one logical call (e.g. each client/device gets
   * phone.callee_ended). isCallAlreadyLogged only helps after a note exists — concurrent requests
   * can both pass that check. This INSERT wins the race so only one handler logs the call.
   */
  async ensureZoomWebhookDedupTable(client) {
    if (zoomWebhookDedupTableReady) return;
    await client.query(`
      CREATE TABLE IF NOT EXISTS zoom_webhook_processed_calls (
        call_id VARCHAR(128) PRIMARY KEY,
        created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
      )
    `);
    zoomWebhookDedupTableReady = true;
  }

  /** @returns {Promise<boolean>} true if this request should run processEndedCallEvent */
  async tryClaimZoomCallWebhook(callId) {
    if (!callId) return true;
    const client = await this.pool.connect();
    try {
      await this.ensureZoomWebhookDedupTable(client);
      const r = await client.query(
        `INSERT INTO zoom_webhook_processed_calls (call_id) VALUES ($1)
         ON CONFLICT (call_id) DO NOTHING
         RETURNING call_id`,
        [String(callId)]
      );
      return r.rows.length > 0;
    } finally {
      client.release();
    }
  }

  async startCall(req, res) {
    try {
      const user = req.user;
      if (!user) {
        return res.status(401).json({ success: false, message: "Authentication required" });
      }

      const { jobSeekerId, toNumber } = req.body || {};
      if (!jobSeekerId || !toNumber) {
        return res.status(400).json({ success: false, message: "jobSeekerId and toNumber are required" });
      }

      const normalizedTo = this.normalizePhone(toNumber);
      if (!normalizedTo) {
        return res.status(400).json({ success: false, message: "Invalid destination phone number" });
      }

      const client = await this.pool.connect();
      try {
        const jsResult = await client.query("SELECT id FROM job_seekers WHERE id = $1", [jobSeekerId]);
        if (!jsResult.rows[0]) {
          return res.status(404).json({ success: false, message: "Job seeker not found" });
        }
      } finally {
        client.release();
      }

      await this.pendingCallModel.initTable();
      await this.pendingCallModel.create({
        candidateId: jobSeekerId,
        phoneNumber: normalizedTo,
        recruiterUserId: user.id || null,
        targetE164: normalizedTo,
      });

      // console.log("CALL_STARTED (JS)", { recruiterUserId: user.id || null, jobSeekerId, normalizedTo });

      return res.status(200).json({
        success: true,
        message: "Call ready to start via Zoom Phone client",
        normalizedTo,
      });
    } catch (error) {
      console.error("Error starting Zoom Phone call:", error);
      return res.status(500).json({
        success: false,
        message: "An error occurred while starting Zoom Phone call",
        error: process.env.NODE_ENV === "production" ? undefined : error.message,
      });
    }
  }

  async handleWebhook(req, res) {
    try {
      const event = req.body?.event;
      const payload = req.body?.payload || {};

      const zoomWebhookVerbose =
        process.env.ZOOM_WEBHOOK_DEBUG === "1" || process.env.ZOOM_WEBHOOK_DEBUG === "true";
      console.log("[Zoom Webhook] event:", event);
      if (zoomWebhookVerbose) {
        console.log("[Zoom Webhook] payload:", payload);
      }

      if (event === "endpoint.url_validation") {
        const plainToken = payload?.plainToken || payload?.plain_token;
        if (!plainToken) {
          return res.status(400).json({ success: false, message: "plainToken missing in validation request" });
        }
        const secret = process.env.ZOOM_WEBHOOK_SECRET || process.env.ZOOM_WEBHOOK_SECRET_TOKEN || "";
        const encryptedToken = crypto.createHmac("sha256", secret).update(String(plainToken)).digest("hex");
        return res.status(200).json({ plainToken, encryptedToken });
      }

      const authHeader = req.headers["authorization"];
      const bearerToken = typeof authHeader === "string" ? authHeader.split(" ")[1] : null;
      const verificationToken = process.env.ZOOM_VERIFICATION_TOKEN;
      const tokenValid = bearerToken && verificationToken && bearerToken === verificationToken;

      const signature = req.headers["x-zm-signature"] || req.headers["x-zoom-signature-256"] || req.headers["x-zoom-signature"];
      const timestamp = req.headers["x-zm-request-timestamp"] || req.headers["x-zoom-request-timestamp"] || req.headers["x-zoom-timestamp"];
      const rawBody = req.rawBody || JSON.stringify(req.body || {});
      const signatureValid = verifyWebhookSignature(rawBody, signature, timestamp);

      const allowInsecureTest = process.env.NODE_ENV !== "production" && req.headers["x-zoom-test-webhook"] === "allow-insecure";

      if (!tokenValid && !signatureValid && !allowInsecureTest) {
        return res.status(401).json({ success: false, message: "Invalid Zoom webhook signature/token" });
      }

      if (event === "phone.sms_received" || event === "phone.sms_sent") {
        try {
          const { processZoomSmsWebhook, processZoomHmSmsWebhook } = require("../sms-webhook/routes/webhooks/zoom.js");
          await processZoomSmsWebhook(this.pool, req.body, {
            jobSeekerModel: this.jobSeekerModel,
            ensureZoomSmsTables,
            findJobSeekerIdByPhoneForSms: (_pool, number) => this.findJobSeekerIdByPhone(number),
            findUserIdByPhoneForSms,
          });
          await processZoomHmSmsWebhook(this.pool, req.body, {
            hiringManagerModel: this.hiringManagerModel,
            ensureZoomSmsHmTables,
            findHiringManagerIdByPhoneForSms,
            findUserIdByPhoneForSms,
          });
        } catch (smsErr) {
          console.error("[Zoom Webhook] SMS processing error:", smsErr);
        }
        return res.sendStatus(200);
      }

      if (event !== "phone.caller_ended" && event !== "phone.callee_ended") {
        return res.sendStatus(200);
      }

      const data = payload?.object || {};
      const callId = data?.call_id;

      // Deduplication check: Exit if already logged
      if (callId) {
        const alreadyLogged = await this.isCallAlreadyLogged(callId);
        if (alreadyLogged) {
          console.log(`[Zoom Webhook] Skipping event ${event} for call ${callId} - already logged.`);
          return res.sendStatus(200);
        }
      }

      const callerType = data?.caller?.extension_type;
      const directionFromData = data?.direction;
      const isOutbound = directionFromData ? directionFromData === "outbound" : callerType !== "pstn";

      if (isOutbound && event === "phone.callee_ended") {
        console.log(`[Zoom Webhook] Skipping callee_ended for outbound call ${data.call_id}`);
        return res.sendStatus(200);
      }
      if (!isOutbound && event === "phone.caller_ended") {
        console.log(`[Zoom Webhook] Skipping caller_ended for inbound call ${data.call_id}`);
        return res.sendStatus(200);
      }

      // Zoom sends an extra callee_ended per device; the "other device" leg has no answer time and
      // yields a short bogus duration. Skip it so the real VoIP leg can claim call_id and log talk time.
      const isStubInboundOtherDevice =
        !isOutbound &&
        event === "phone.callee_ended" &&
        data?.handup_result === "Answered by Other Device" &&
        !data?.answer_start_time &&
        !data?.connected_start_time;
      if (isStubInboundOtherDevice) {
        return res.sendStatus(200);
      }

      if (callId) {
        const claimed = await this.tryClaimZoomCallWebhook(callId);
        if (!claimed) {
          console.log(
            `[Zoom Webhook] Skipping ${event} for call ${callId} — another webhook already claimed this call_id.`
          );
          return res.sendStatus(200);
        }
      }

      if (zoomWebhookVerbose) {
        console.log("[Zoom Webhook] object:", data);
      }

      const result = await this.processEndedCallEvent(event, data);
      return res.status(200).json({ success: true, event, debug: result });
    } catch (error) {
      console.error("Error handling Zoom Phone webhook:", error);
      if (!res.headersSent) {
        return res.status(500).json({
          success: false,
          message: "Error handling Zoom Phone webhook",
          error: process.env.NODE_ENV === "production" ? undefined : error.message,
        });
      }
    }
  }

  async processEndedCallEvent(event, data) {
    const callId = data?.call_id || null;
    const fromNumber = this.normalizePhone(data?.caller?.phone_number);
    const toNumber = this.normalizePhone(data?.callee?.phone_number);
    const answerAt = data?.answer_start_time || null;
    const connectedAt = data?.connected_start_time || null;
    const ringingAt = data?.ringing_start_time || null;
    const endTime = data?.call_end_time || null;

    // Prefer answer/connected time so duration matches billed talk time; then ring start (unanswered / voicemail).
    const startTime = answerAt || connectedAt || ringingAt;
    const durationSeconds =
      startTime && endTime
        ? Math.max(0, Math.floor((new Date(endTime).getTime() - new Date(startTime).getTime()) / 1000))
        : null;

    // Zoom user identifier: caller.user_id (outbound) or callee.user_id (inbound)
    const zoomUserId = data?.caller?.user_id || data?.callee?.user_id || data?.user_id || null;
    const callerType = data?.caller?.extension_type;
    const directionFromData = data?.direction;
    const direction = directionFromData || (callerType === "pstn" ? "inbound" : "outbound");
    const userName = this.getRecruiterDisplayNameFromPayload(direction, data);

    if (process.env.ZOOM_WEBHOOK_DEBUG === "1" || process.env.ZOOM_WEBHOOK_DEBUG === "true") {
      console.log(`[Zoom Webhook] processEndedCallEvent: ${event}`, { callId, fromNumber, toNumber, direction });
    }

    // ── 1. Try to match a pending HM call first ──────────────────────────────
    let pendingHmCall = null;
    let hmIdOverride = null;

    try {
      await this.pendingHmCallModel.initTable();
      for (const lookupNumber of [toNumber, fromNumber].filter(Boolean)) {
        pendingHmCall = await this.pendingHmCallModel.findLatestByPhoneNumber(lookupNumber);
        if (pendingHmCall) {
          hmIdOverride = pendingHmCall.hiring_manager_id || null;
          console.log(`[Zoom Webhook] Matched pending HM call id=${pendingHmCall.id} hmId=${hmIdOverride}`);
          break;
        }
      }
    } catch (error) {
      console.warn("[Zoom Webhook] Error matching pending HM call:", error);
    }

    const hmRecruiterUserId = await this.resolveRecruiterUserIdForCall(direction, data, {
      recruiterUserIdOverride: pendingHmCall?.recruiter_user_id || null,
    });
    const hmCallResult = await this.logHmCallNote({
      callId, direction, fromNumber,
      toNumber: toNumber || pendingHmCall?.phone_number || null,
      durationSeconds, zoomUserId, startedAt: startTime, endedAt: endTime,
      userName, hiringManagerIdOverride: hmIdOverride,
      recruiterUserIdResolved: hmRecruiterUserId,
    });

    if (hmCallResult?.logged) {
      if (pendingHmCall?.id) {
        try {
          await this.pendingHmCallModel.markCompleted(pendingHmCall.id);
          console.log(`[Zoom Webhook] Marked pending_hm_calls id=${pendingHmCall.id} as completed`);
        } catch (error) {
          console.warn("[Zoom Webhook] Error marking pending HM call completed:", error);
        }
      }

      return {
        callId, fromNumber, toNumber,
        pendingHmCallId: pendingHmCall?.id || null,
        hmIdLogged: hmCallResult?.hiringManagerId || null,
        hmCallLogged: Boolean(hmCallResult?.logged),
        jobSeekerIdLogged: null,
        callLogged: Boolean(hmCallResult?.logged),
      };
    }

    // ── 2. Fall back to job seeker matching ──────────────────────────────────
    let pendingCall = null;
    let jobSeekerIdOverride = null;

    try {
      await this.pendingCallModel.initTable();
      for (const lookupNumber of [toNumber, fromNumber].filter(Boolean)) {
        pendingCall = await this.pendingCallModel.findLatestByPhoneNumber(lookupNumber);
        if (pendingCall) {
          jobSeekerIdOverride = pendingCall.candidate_id || null;
          break;
        }
      }
    } catch (error) {
      // console.warn("Error matching pending call:", error); // JS debug — commented out
    }

    const recruiterUserId = await this.resolveRecruiterUserIdForCall(direction, data, {
      recruiterUserIdOverride: pendingCall?.recruiter_user_id || null,
    });
    const callResult = await this.logCallNote({
      callId, direction, fromNumber,
      toNumber: toNumber || pendingCall?.phone_number || null,
      durationSeconds, zoomUserId, startedAt: startTime, endedAt: endTime,
      userName, jobSeekerIdOverride,
      recruiterUserIdResolved: recruiterUserId,
    });

    if (pendingCall?.id) {
      try {
        await this.pendingCallModel.markCompleted(pendingCall.id);
      } catch (error) {
        // console.warn("Error marking pending call completed:", error); // JS debug — commented out
      }
    }

    return {
      callId, fromNumber, toNumber,
      pendingCallId: pendingCall?.id || null,
      jobSeekerIdLogged: callResult?.jobSeekerId || null,
      callLogged: Boolean(callResult?.logged),
    };
  }

  // ── Hiring Manager call note ─────────────────────────────────────────────
  getRecruiterDisplayNameFromPayload(direction, data) {
    if (direction === "inbound") {
      const n = data?.callee?.name;
      return n && String(n).trim() ? String(n).trim() : null;
    }
    const n = data?.caller?.name;
    return n && String(n).trim() ? String(n).trim() : null;
  }

  /**
   * Inbound: map callee Zoom extension (VoIP user) to CMS user. Outbound: pending override or Zoom user id if stored.
   */
  async resolveRecruiterUserIdForCall(direction, data, { recruiterUserIdOverride }) {
    if (recruiterUserIdOverride != null && recruiterUserIdOverride !== "") {
      const n = Number(recruiterUserIdOverride);
      return Number.isFinite(n) ? n : recruiterUserIdOverride;
    }
    if (direction === "inbound") {
      const callee = data?.callee || {};
      const conn = String(callee.connection_type || "").toLowerCase();
      const isVoipUser =
        callee.extension_type &&
        callee.extension_type !== "pstn" &&
        conn.includes("voip") &&
        callee.extension_number != null &&
        String(callee.extension_number).trim() !== "";
      if (isVoipUser) {
        const row = await this.userModel.getByZoomExtensionNumber(callee.extension_number);
        if (row?.id != null) return row.id;
      }
    }
    return (await this.findUserIdByZoomIdentifier(data?.caller?.user_id || data?.callee?.user_id || null)) || null;
  }

  async logHmCallNote({
    callId, direction, fromNumber, toNumber, durationSeconds,
    zoomUserId, startedAt, endedAt, userName,
    hiringManagerIdOverride, recruiterUserIdResolved,
  }) {
    try {
      const number = direction === "inbound" ? fromNumber : toNumber || fromNumber;
      let hiringManagerId = hiringManagerIdOverride || null;
      if (!hiringManagerId) {
        hiringManagerId =
          (await findHiringManagerIdByPhoneForSms(this.pool, number)) ||
          (await findHiringManagerIdByPhoneForSms(this.pool, fromNumber)) ||
          (await findHiringManagerIdByPhoneForSms(this.pool, toNumber));
      }
      if (!hiringManagerId) {
        return { logged: false, hiringManagerId: null };
      }
      const userId = recruiterUserIdResolved ?? (await this.findUserIdByZoomIdentifier(zoomUserId));
      const durationText = this.formatDuration(durationSeconds);
      const dateText = this.formatDate(endedAt || startedAt || new Date());
      const directionLabel = direction === "inbound" ? "Inbound" : direction === "outbound" ? "Outbound" : "Unknown";

      const lines = [
        "Call Log",
        `Type: ${directionLabel}`,
        `Number: ${this.formatPhoneForDisplay(number)}`,
        `Duration: ${durationText}`,
        ...(userName ? [`Recruiter: ${userName}`] : []),
        `Date: ${dateText}`,
      ];

      // Add note to hiring manager record using the model method
      await this.hiringManagerModel.addNote(
        hiringManagerId,
        lines.join("\n"),
        userId || null,
        "Zoom Call",
        [{
          type: "zoom_call",
          id: callId || `${Date.now()}`,
          display: callId ? `Zoom Call #${callId}` : "Zoom Call",
          value: callId ? `#${callId}` : "Zoom Call",
          source: "zoom_phone_webhook",
          zoomUserId, direction, fromNumber, toNumber,
          durationSeconds, startedAt, endedAt,
        }]
      );

      console.log("[Zoom Webhook] HM call logged", { callId, hiringManagerId, createdByUserId: userId || null });
      return { logged: true, hiringManagerId };
    } catch (error) {
      console.error("[Zoom Webhook] Error logging HM call note:", error);
      return { logged: false, hiringManagerId: null, error: error?.message || String(error) };
    }
  }

  async findJobSeekerIdByPhone(number) {
    if (!number) return null;
    const client = await this.pool.connect();
    try {
      const norm = this.normalizePhone(number);
      const digits = norm ? String(norm).replace(/[^\d]/g, "") : "";
      const last10 = digits.length >= 10 ? digits.slice(-10) : digits;
      if (!last10) return null;

      const labelEntries = await Promise.all(
        JS_PHONE_FIELD_NAMES.map(async (fieldName) => {
          const label = await this.customFieldModel.getFieldLabelByFieldName(JS_ENTITY_TYPE, fieldName);
          return { fieldName, label };
        })
      );

      for (const { label } of labelEntries) {
        if (!label) continue;
        const safeLabel = label.replace(/'/g, "''");
        const cfResult = await client.query(
          `SELECT id FROM job_seekers
           WHERE RIGHT(regexp_replace(COALESCE(custom_fields->>'${safeLabel}', ''), '\\D', '', 'g'), 10) = $1
           ORDER BY id LIMIT 1`,
          [last10]
        );
        if (cfResult.rows[0]) return cfResult.rows[0].id;
      }

      const fallbackResult = await client.query(
        `SELECT id FROM job_seekers
         WHERE RIGHT(regexp_replace(COALESCE(phone, ''), '\\D', '', 'g'), 10) = $1
            OR RIGHT(regexp_replace(COALESCE(mobile_phone, ''), '\\D', '', 'g'), 10) = $1
         ORDER BY id LIMIT 1`,
        [last10]
      );
      return fallbackResult.rows[0]?.id || null;
    } catch (error) {
      console.error("Error finding job seeker by phone:", error);
      return null;
    } finally {
      client.release();
    }
  }

  async findUserIdByZoomIdentifier(zoomUserId) {
    if (!zoomUserId) return null;
    try {
      const user = this.userModel.getByZoomId ? await this.userModel.getByZoomId(zoomUserId) : null;
      return user?.id || null;
    } catch (error) {
      console.error("Error finding user by Zoom ID:", error);
      return null;
    }
  }

  formatPhoneForDisplay(number) {
    if (!number) return "Unknown";
    const digits = String(number).replace(/[^\d]/g, "");
    if (digits.length === 10) return `(${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}`;
    if (digits.length === 11 && digits.startsWith("1")) return `+1 (${digits.slice(1, 4)}) ${digits.slice(4, 7)}-${digits.slice(7)}`;
    return number;
  }

  formatDuration(seconds) {
    if (!seconds || Number.isNaN(Number(seconds))) return "Unknown";
    const s = Math.max(0, parseInt(seconds, 10));
    const m = Math.floor(s / 60);
    const r = s % 60;
    return m === 0 ? `${r}s` : `${m}m ${r}s`;
  }

  formatDate(dateLike) {
    if (!dateLike) return new Date().toLocaleString("en-US");
    const d = new Date(dateLike);
    if (Number.isNaN(d.getTime())) return String(dateLike);
    return d.toLocaleString("en-US", { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" });
  }

  async logCallNote({
    callId, direction, fromNumber, toNumber, durationSeconds,
    zoomUserId, startedAt, endedAt, userName,
    jobSeekerIdOverride, recruiterUserIdResolved,
  }) {
    try {
      const number = direction === "inbound" ? fromNumber : toNumber || fromNumber;

      let jobSeekerId = jobSeekerIdOverride || null;
      if (!jobSeekerId) {
        jobSeekerId =
          (await this.findJobSeekerIdByPhone(number)) ||
          (await this.findJobSeekerIdByPhone(fromNumber)) ||
          (await this.findJobSeekerIdByPhone(toNumber));
      }

      if (!jobSeekerId) {
        // console.warn("No matching job seeker for number", number); // JS debug — commented out
        return { logged: false, jobSeekerId: null };
      }

      const userId = recruiterUserIdResolved ?? (await this.findUserIdByZoomIdentifier(zoomUserId));
      const durationText = this.formatDuration(durationSeconds);
      const dateText = this.formatDate(endedAt || startedAt || new Date());
      const directionLabel = direction === "inbound" ? "Inbound" : direction === "outbound" ? "Outbound" : "Unknown";

      const lines = [
        "Call Log",
        `Type: ${directionLabel}`,
        `Number: ${this.formatPhoneForDisplay(number)}`,
        `Duration: ${durationText}`,
        ...(userName ? [`Recruiter: ${userName}`] : []),
        `Date: ${dateText}`,
      ];

      await this.jobSeekerModel.addNoteAndUpdateContact(
        jobSeekerId,
        lines.join("\n"),
        userId || null,
        "call",
        "Zoom Call",
        [{
          type: "zoom_call",
          id: callId || `${Date.now()}`,
          display: callId ? `Zoom Call #${callId}` : "Zoom Call",
          value: callId ? `#${callId}` : "Zoom Call",
          source: "zoom_phone_webhook",
          zoomUserId, direction, fromNumber, toNumber, durationSeconds, startedAt, endedAt,
        }],
      );

      // console.log("CALL_LOGGED", { callId, jobSeekerId, createdByUserId: userId || null }); // JS debug — commented out
      return { logged: true, jobSeekerId };
    } catch (error) {
      console.error("Error logging call note:", error);
      return { logged: false, jobSeekerId: null, error: error?.message || String(error) };
    }
  }
}

module.exports = ZoomPhoneController;
