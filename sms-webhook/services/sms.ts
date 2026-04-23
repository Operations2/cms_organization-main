export type SmsDirection = "incoming" | "outgoing";

export interface ParsedZoomSms {
  eventType: string;
  direction: SmsDirection;
  from: string | null;
  toMembers: Array<{ phone_number?: string | null; display_name?: string | null }>;
  message: string;
  messageId: string | null;
  sessionId: string | null;
  timestamp: string | null;
  attachments: Array<{ file_name?: string; name?: string; [k: string]: unknown }>;
  raw: Record<string, unknown>;
}

export function parseZoomSmsWebhookBody(body: unknown): ParsedZoomSms | null {
  if (!body || typeof body !== "object") return null;
  const b = body as Record<string, unknown>;
  const eventType = typeof b.event === "string" ? b.event : "";
  if (eventType !== "phone.sms_received" && eventType !== "phone.sms_sent") {
    return null;
  }

  const payload = b.payload;
  if (!payload || typeof payload !== "object") return null;
  const p = payload as Record<string, unknown>;
  const sms = p.object;
  if (!sms || typeof sms !== "object") return null;
  const o = sms as Record<string, unknown>;

  const sender = (o.sender && typeof o.sender === "object" ? o.sender : {}) as Record<
    string,
    unknown
  >;
  const from =
    typeof sender.phone_number === "string"
      ? sender.phone_number
      : sender.phone_number != null
        ? String(sender.phone_number)
        : null;

  const toMembers = Array.isArray(o.to_members)
    ? (o.to_members as Array<{ phone_number?: string | null; display_name?: string | null }>)
    : [];

  const message = typeof o.message === "string" ? o.message : "";
  const messageId =
    o.message_id != null && String(o.message_id).trim() !== ""
      ? String(o.message_id).trim()
      : null;
  const sessionId =
    o.session_id != null && String(o.session_id).trim() !== ""
      ? String(o.session_id).trim()
      : null;
  const timestamp =
    typeof o.date_time === "string" ? o.date_time : o.date_time != null ? String(o.date_time) : null;
  const attachments = Array.isArray(o.attachments)
    ? (o.attachments as ParsedZoomSms["attachments"])
    : [];

  const direction: SmsDirection = eventType === "phone.sms_sent" ? "outgoing" : "incoming";

  if (!messageId) return null;
  const trimmed = message.trim();
  if (!trimmed && attachments.length === 0) return null;

  return {
    eventType,
    direction,
    from,
    toMembers,
    message: trimmed,
    messageId,
    sessionId,
    timestamp,
    attachments,
    raw: o as Record<string, unknown>,
  };
}

export function attachmentDisplayName(att: ParsedZoomSms["attachments"][0]): string {
  const n = att?.file_name ?? att?.name;
  return typeof n === "string" && n.trim() ? n.trim() : "attachment";
}
