const { processParsedSms } = require("../../services/notes");
const { processParsedSmsHm } = require("../../services/notesHm");
const { parseZoomSmsWebhookBody } = require("../../services/sms");

async function processZoomSmsWebhook(pool, body, deps) {
  const parsed = parseZoomSmsWebhookBody(body);
  if (!parsed) return { handled: false };
  await processParsedSms(pool, parsed, deps);
  return { handled: true };
}

async function processZoomHmSmsWebhook(pool, body, deps) {
  const parsed = parseZoomSmsWebhookBody(body);
  if (!parsed) return { handled: false };
  await processParsedSmsHm(pool, parsed, deps);
  return { handled: true };
}

module.exports = { processZoomSmsWebhook, processZoomHmSmsWebhook };
