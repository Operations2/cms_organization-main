/**
 * Unit tests for compiled Zoom SMS webhook helpers (fixtures derived from zoom-webhook-log.json).
 */
const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const root = path.join(__dirname, "..", "dist", "sms-webhook");
const { normalizePhone, buildConversationId } = require(path.join(root, "utils", "phone.js"));
const { formatSmsBracketTime } = require(path.join(root, "utils", "time.js"));
const { parseZoomSmsWebhookBody, attachmentDisplayName } = require(path.join(
  root,
  "services",
  "sms.js"
));

/** Outgoing sample: log entry ~line 545 (raw shape under payload.object). */
const fixtureSmsSent = {
  event: "phone.sms_sent",
  payload: {
    object: {
      sender: {
        id: "Wy89kdSzQqaUcs8W8_5_0Q",
        type: "user",
        phone_number: "14013214511",
        display_name: "Cara Campanelli",
      },
      owner: { type: "user", id: "Wy89kdSzQqaUcs8W8_5_0Q" },
      message:
        "Thank you for your response! We don't have anything out that way at the moment, but I will keep you posted if we do!",
      attachments: [],
      failure_reason: "",
      to_members: [{ phone_number: "19789353962" }],
      session_id: "169fac63898da09b97fcd351d5b71030",
      message_id: "EA77BE87-A399-4778-AC6A-763FACC24E5C",
      message_type: 1,
      date_time: "2026-03-18T19:03:02Z",
    },
  },
};

/** Incoming sample: log entry ~line 907. */
const fixtureSmsReceived = {
  event: "phone.sms_received",
  payload: {
    object: {
      sender: { phone_number: "17816581922" },
      owner: { type: "user", id: "u8r0Cnd2SRGrV2Y9YSxPIw" },
      message: "Hello Nicole, Yes, I confirmed it",
      attachments: [],
      to_members: [
        {
          id: "u8r0Cnd2SRGrV2Y9YSxPIw",
          type: "user",
          phone_number: "14014914106",
          display_name: "Nicole Saillant",
          is_message_owner: true,
        },
      ],
      session_id: "89276467d9d86506025e86ae002f20f2",
      message_id: "IQ-dEQkq4r-RQ-qAMFEiI9nTQ",
      message_type: 1,
      date_time: "2026-03-18T19:10:13Z",
    },
  },
};

describe("zoom SMS webhook helpers", () => {
  describe("phone", () => {
    it("normalizes 10-digit US to E.164 with default country", () => {
      assert.equal(normalizePhone("9789353962"), "+19789353962");
      assert.equal(normalizePhone("+19789353962"), "+19789353962");
    });

    it("buildConversationId sorts unique digit groups", () => {
      const id = buildConversationId("+14013214511", [{ phone_number: "9789353962" }]);
      assert.equal(id, "14013214511-19789353962");
    });
  });

  describe("time", () => {
    let prevTz;
    before(() => {
      prevTz = process.env.SMS_LOG_TZ;
    });
    after(() => {
      if (prevTz === undefined) delete process.env.SMS_LOG_TZ;
      else process.env.SMS_LOG_TZ = prevTz;
    });

    it("formats UTC bracket time with seconds for ISO string", () => {
      delete process.env.SMS_LOG_TZ;
      assert.equal(formatSmsBracketTime("2026-03-18T19:03:02Z"), "19:03:02");
    });
  });

  describe("sms parser", () => {
    it("returns null for non-SMS events", () => {
      assert.equal(parseZoomSmsWebhookBody({ event: "phone.cdr.completed", payload: {} }), null);
    });

    it("parses sms_sent as outgoing", () => {
      const p = parseZoomSmsWebhookBody(fixtureSmsSent);
      assert(p);
      assert.equal(p.direction, "outgoing");
      assert.equal(p.messageId, "EA77BE87-A399-4778-AC6A-763FACC24E5C");
      assert.equal(p.sessionId, "169fac63898da09b97fcd351d5b71030");
    });

    it("parses sms_received as incoming", () => {
      const p = parseZoomSmsWebhookBody(fixtureSmsReceived);
      assert(p);
      assert.equal(p.direction, "incoming");
      assert.equal(p.message, "Hello Nicole, Yes, I confirmed it");
    });

    it("attachmentDisplayName falls back sensibly", () => {
      assert.equal(attachmentDisplayName({}), "attachment");
      assert.equal(attachmentDisplayName({ file_name: "pic.png" }), "pic.png");
    });
  });
});
