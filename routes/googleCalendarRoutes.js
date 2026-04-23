const express = require("express");
const { createCalendarEvent } = require("../services/googleCalendarService");

function createGoogleCalendarRouter(authMiddleware) {
  const router = express.Router();
  const { verifyToken } = authMiddleware;

  router.use(verifyToken);

  router.post("/events", async (req, res) => {
    try {
      const { event, attendees, sendUpdates } = req.body || {};
      const created = await createCalendarEvent({ event, attendees, sendUpdates });
      return res.status(201).json({
        success: true,
        event: created,
      });
    } catch (error) {
      console.error("Error creating Google calendar event:", error);
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to create Google calendar event",
      });
    }
  });

  return router;
}

module.exports = createGoogleCalendarRouter;
