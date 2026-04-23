import type { Pool } from "pg";
import { processParsedSms, type ZoomSmsWebhookDeps } from "../../services/notes";
import { processParsedSmsHm } from "../../services/notesHm";
import { parseZoomSmsWebhookBody } from "../../services/sms";

export async function processZoomSmsWebhook(
  pool: Pool,
  body: unknown,
  deps: ZoomSmsWebhookDeps
): Promise<{ handled: boolean }> {
  const parsed = parseZoomSmsWebhookBody(body);
  if (!parsed) return { handled: false };
  await processParsedSms(pool, parsed, deps);
  return { handled: true };
}

export async function processZoomHmSmsWebhook(
  pool: Pool,
  body: unknown,
  deps: any
): Promise<{ handled: boolean }> {
  const parsed = parseZoomSmsWebhookBody(body);
  if (!parsed) return { handled: false };
  await processParsedSmsHm(pool as any, parsed as any, deps);
  return { handled: true };
}
