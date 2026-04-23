const express = require('express');
const jwt = require('jsonwebtoken');

function createCustomFieldRouter(customFieldController, authMiddleware) {
    const router = express.Router();
    const { verifyToken, checkRole } = authMiddleware;

    // Combined middleware that allows both standard user tokens and Job Seeker portal tokens
    const verifyAnyAuth = (req, res, next) => {
        const authHeader = req.headers.authorization;
        if (!authHeader || !authHeader.startsWith('Bearer ')) {
            return res.status(401).json({
                success: false,
                message: 'Access denied. No token provided.'
            });
        }
        const token = authHeader.split(' ')[1];
        try {
            const secretKey = process.env.JWT_SECRET || 'default_secret_key';
            const decoded = jwt.verify(token, secretKey);
            
            // If it's a Job Seeker portal token, allow access to label resolution
            if (decoded.type === 'JOBSEEKER_PORTAL') {
                req.portalUser = decoded;
                return next();
            }
            
            // Otherwise, fall back to standard verifyToken for admin/staff
            return verifyToken(req, res, next);
        } catch (e) {
            return res.status(401).json({
                success: false,
                message: 'Invalid or expired token'
            });
        }
    };

    // Public/JobSeeker-accessible label endpoint
    router.get('/field-label', verifyAnyAuth, customFieldController.getFieldLabelByFieldName);

    // Standard admin/staff routes
    router.use(verifyToken);

    // Get all custom fields for an entity type
    router.get('/entity/:entityType', customFieldController.getByEntityType);
    router.put('/entity/:entityType/reorder', checkRole('admin', 'owner'), customFieldController.reorderByEntityType);

    router.get(
        '/check-label-unique',
        checkRole('admin', 'owner'),
        customFieldController.checkLabelUnique
    );

    // Get custom field by ID
    router.get('/:id', customFieldController.getById);

    // Get history for a custom field
    router.get('/:id/history', customFieldController.getHistory);

    // Create new custom field (admin/owner only)
    router.post('/', checkRole('admin', 'owner'), customFieldController.create);

    // Update custom field by ID (admin/owner only)
    router.put('/:id', checkRole('admin', 'owner'), customFieldController.update);

    // Delete custom field by ID (admin/owner only)
    router.delete('/:id', checkRole('admin', 'owner'), customFieldController.delete);

    return router;
}

module.exports = createCustomFieldRouter;