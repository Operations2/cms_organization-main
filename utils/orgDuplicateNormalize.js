/**
 * Normalization for organization duplicate checks (must match client
 * app/api/organizations/check-duplicates/route.ts behavior).
 */

function normalizePhone(value) {
    if (value == null || typeof value !== 'string') return '';
    return value.replace(/\D/g, '').trim();
}

function normalizeWebsite(value) {
    if (value == null || typeof value !== 'string') return '';
    const trimmed = value.trim().toLowerCase();
    if (!trimmed) return '';
    try {
        const url = trimmed.startsWith('http') ? new URL(trimmed) : new URL(`https://${trimmed}`);
        const host = url.hostname.replace(/^www\./, '');
        return host || trimmed;
    } catch {
        return trimmed;
    }
}

module.exports = { normalizePhone, normalizeWebsite };
