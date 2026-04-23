/**
 * Format wall time for transcript lines. Default timezone UTC; override with SMS_LOG_TZ (IANA, e.g. America/New_York).
 */

function formatSmsBracketTime(isoDateTime) {
  if (!isoDateTime) return "??:??";
  const d = new Date(isoDateTime);
  if (Number.isNaN(d.getTime())) return "??:??";
  const tz = process.env.SMS_LOG_TZ || "UTC";
  try {
    const s = d.toLocaleTimeString("en-GB", {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
      timeZone: tz,
    });
    // HH:mm:ss — disambiguates order when multiple texts share the same minute
    const parts = s.split(":");
    if (parts.length >= 3) return `${parts[0]}:${parts[1]}:${parts[2]}`;
    if (s.length >= 5) return `${s.slice(0, 5)}:00`;
    return s;
  } catch {
    const h = d.getUTCHours();
    const m = d.getUTCMinutes();
    const sec = d.getUTCSeconds();
    return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}`;
  }
}

module.exports = { formatSmsBracketTime };
