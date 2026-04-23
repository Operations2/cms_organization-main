/**
 * Hiring Manager click-to-call controller.
 * Uses pending_hm_calls table (separate from pending_calls which is FK'd to job_seekers).
 */

const PendingHmCall = require('../models/PendingHmCall');

function normalizePhone(number) {
    if (!number) return null;
    let n = String(number).trim().replace(/[^\d+]/g, '');
    if (!n) return null;
    if (!n.startsWith('+') && /^[0-9]+$/.test(n) && n.length < 10) return n; // extension
    if (!n.startsWith('+') && /^[0-9]+$/.test(n)) {
        const defaultCountry = process.env.DEFAULT_PHONE_COUNTRY_CODE || '1';
        n = `+${defaultCountry}${n}`;
    }
    return n;
}

class HmCallController {
    constructor(pool) {
        this.pool = pool;
        this.pendingHmCallModel = new PendingHmCall(pool);
    }

    async startCall(req, res) {
        try {
            const user = req.user;
            if (!user) {
                return res.status(401).json({ success: false, message: 'Authentication required' });
            }

            const { hiringManagerId, phoneNumber, fieldName } = req.body || {};
            if (!hiringManagerId || !phoneNumber) {
                return res.status(400).json({
                    success: false,
                    message: 'hiringManagerId and phoneNumber are required',
                });
            }

            const normalized = normalizePhone(phoneNumber);
            if (!normalized) {
                return res.status(400).json({ success: false, message: 'Invalid phone number' });
            }

            // Validate against hiring_managers table
            const client = await this.pool.connect();
            try {
                const result = await client.query(
                    'SELECT id FROM hiring_managers WHERE id = $1',
                    [hiringManagerId]
                );
                if (!result.rows[0]) {
                    return res.status(404).json({ success: false, message: 'Hiring manager not found' });
                }
            } finally {
                client.release();
            }

            const isExt = !String(normalized).startsWith('+');
            await this.pendingHmCallModel.create({
                hiringManagerId,
                phoneNumber: normalized,
                targetE164: isExt ? null : normalized,
                targetExt: isExt ? String(normalized) : null,
                fieldName: fieldName || null,
                recruiterUserId: user.id,
            });

            console.log('Zoom call initiated (hiring manager)', { hiringManagerId, phoneNumber: normalized });

            const dialUrl = `zoomphonecall://${normalized}`;
            return res.status(200).json({ dialUrl });
        } catch (error) {
            console.error('Error starting HM call:', error);
            return res.status(500).json({
                success: false,
                message: 'An error occurred while starting call',
                error: process.env.NODE_ENV === 'production' ? undefined : error.message,
            });
        }
    }
}

module.exports = HmCallController;
