/**
 * Hiring Manager click-to-call routes — POST /api/hiring-managers/calls/start
 */

const express = require('express');

function createHmCallRouter(hmCallController, authMiddleware) {
    const router = express.Router();
    const { verifyToken } = authMiddleware;

    router.use(verifyToken);
    router.post('/start', (req, res) => hmCallController.startCall(req, res));

    return router;
}

module.exports = { createHmCallRouter };
