/**
 * OASIS insertCustomer uses codeString fields for state (e.g. BillState / WorkState).
 * Full names like "Arkansas" are rejected; USPS-style 2-letter codes (e.g. "AR") are required.
 */

const US_STATE_CODES = new Set([
    'AL', 'AK', 'AZ', 'AR', 'CA', 'CO', 'CT', 'DE', 'FL', 'GA',
    'HI', 'ID', 'IL', 'IN', 'IA', 'KS', 'KY', 'LA', 'ME', 'MD',
    'MA', 'MI', 'MN', 'MS', 'MO', 'MT', 'NE', 'NV', 'NH', 'NJ',
    'NM', 'NY', 'NC', 'ND', 'OH', 'OK', 'OR', 'PA', 'RI', 'SC',
    'SD', 'TN', 'TX', 'UT', 'VT', 'VA', 'WA', 'WV', 'WI', 'WY',
    'DC',
]);

/** Lowercase full / common names → USPS code */
const US_STATE_NAME_TO_CODE = {
    alabama: 'AL',
    alaska: 'AK',
    arizona: 'AZ',
    arkansas: 'AR',
    california: 'CA',
    colorado: 'CO',
    connecticut: 'CT',
    delaware: 'DE',
    florida: 'FL',
    georgia: 'GA',
    hawaii: 'HI',
    idaho: 'ID',
    illinois: 'IL',
    indiana: 'IN',
    iowa: 'IA',
    kansas: 'KS',
    kentucky: 'KY',
    louisiana: 'LA',
    maine: 'ME',
    maryland: 'MD',
    massachusetts: 'MA',
    michigan: 'MI',
    minnesota: 'MN',
    mississippi: 'MS',
    missouri: 'MO',
    montana: 'MT',
    nebraska: 'NE',
    nevada: 'NV',
    'new hampshire': 'NH',
    'new jersey': 'NJ',
    'new mexico': 'NM',
    'new york': 'NY',
    'north carolina': 'NC',
    'north dakota': 'ND',
    ohio: 'OH',
    oklahoma: 'OK',
    oregon: 'OR',
    pennsylvania: 'PA',
    'rhode island': 'RI',
    'south carolina': 'SC',
    'south dakota': 'SD',
    tennessee: 'TN',
    texas: 'TX',
    utah: 'UT',
    vermont: 'VT',
    virginia: 'VA',
    washington: 'WA',
    'west virginia': 'WV',
    wisconsin: 'WI',
    wyoming: 'WY',
    'district of columbia': 'DC',
    'washington dc': 'DC',
    'washington d.c.': 'DC',
    'd.c.': 'DC',
};

/**
 * @param {unknown} raw — value from ATS (full name, "AZ", "az", etc.)
 * @returns {string|null} uppercase 2-letter code, or null if unmappable
 */
function normalizeStateForOasisInsert(raw) {
    if (raw == null) return null;
    let s = String(raw).trim();
    if (!s) return null;

    // "AR - Arkansas" or "AR / Arkansas"
    const hyphen = s.split(/[-–/|]/)[0];
    if (hyphen && hyphen.trim().length === 2) {
        s = hyphen.trim();
    }

    const upper = s.toUpperCase();
    if (upper.length === 2 && US_STATE_CODES.has(upper)) {
        return upper;
    }

    const lower = s.toLowerCase().replace(/\s+/g, ' ').trim();
    const fromFull = US_STATE_NAME_TO_CODE[lower];
    if (fromFull) return fromFull;

    return null;
}

module.exports = {
    normalizeStateForOasisInsert,
    US_STATE_CODES,
};
