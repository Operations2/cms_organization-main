const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const GOOGLE_CALENDAR_BASE = "https://www.googleapis.com/calendar/v3";

let accessTokenCache = {
  token: null,
  expiresAtMs: 0,
};

function getRequiredEnv(name) {
  const value = process.env[name];
  if (!value || !String(value).trim()) {
    throw new Error(`Missing env var: ${name}`);
  }
  return String(value).trim();
}

async function refreshAccessToken() {
  const now = Date.now();
  if (accessTokenCache.token && now < accessTokenCache.expiresAtMs - 30_000) {
    return accessTokenCache.token;
  }

  const clientId = getRequiredEnv("GOOGLE_CLIENT_ID");
  const clientSecret = getRequiredEnv("GOOGLE_CLIENT_SECRET");
  const refreshToken = getRequiredEnv("GOOGLE_REFRESH_TOKEN");

  const body = new URLSearchParams({
    client_id: clientId,
    client_secret: clientSecret,
    refresh_token: refreshToken,
    grant_type: "refresh_token",
  });

  const response = await fetch(GOOGLE_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data.access_token) {
    const msg = data.error_description || data.error || "Unable to refresh access token";
    throw new Error(`Google token refresh failed: ${msg}`);
  }

  const expiresInSec = Number(data.expires_in || 3600);
  accessTokenCache = {
    token: data.access_token,
    expiresAtMs: now + expiresInSec * 1000,
  };
  return data.access_token;
}

function normalizeAttendees(attendees) {
  if (!Array.isArray(attendees)) return [];
  const seen = new Set();
  const out = [];
  for (const raw of attendees) {
    const email =
      typeof raw === "string"
        ? raw.trim()
        : raw && typeof raw.email === "string"
          ? raw.email.trim()
          : "";
    if (!email) continue;
    const key = email.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ email });
  }
  return out;
}

async function createCalendarEvent({ event, attendees, sendUpdates = "all" }) {
  const token = await refreshAccessToken();
  const calendarId = process.env.GOOGLE_CALENDAR_ID || "primary";
  const safeCalendarId = encodeURIComponent(calendarId);
  const safeSendUpdates =
    sendUpdates === "none" || sendUpdates === "externalOnly" ? sendUpdates : "all";

  const eventPayload = {
    summary: event?.subject || "Appointment",
    description: event?.body?.content || event?.description || "",
    start: {
      dateTime: event?.start?.dateTime,
      timeZone: event?.start?.timeZone || process.env.GOOGLE_CALENDAR_TIMEZONE || "UTC",
    },
    end: {
      dateTime: event?.end?.dateTime,
      timeZone: event?.end?.timeZone || process.env.GOOGLE_CALENDAR_TIMEZONE || "UTC",
    },
    attendees: normalizeAttendees(attendees),
    location: event?.location?.displayName || undefined,
  };

  if (!eventPayload.start.dateTime || !eventPayload.end.dateTime) {
    throw new Error("start.dateTime and end.dateTime are required");
  }

  const response = await fetch(
    `${GOOGLE_CALENDAR_BASE}/calendars/${safeCalendarId}/events?sendUpdates=${encodeURIComponent(safeSendUpdates)}`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(eventPayload),
    },
  );

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const msg = data.error?.message || data.message || "Failed to create Google calendar event";
    throw new Error(msg);
  }

  return data;
}

module.exports = {
  createCalendarEvent,
};
