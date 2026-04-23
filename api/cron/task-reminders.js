// Legacy endpoint retained for compatibility. QStash now handles task reminder timing.

async function handler(req, res) {
  if (req.headers.authorization !== `Bearer ${process.env.CRON_SECRET}`) {
    return res.status(401).json({ error: "Unauthorized" });
  }

  try {
    return res.status(200).json({
      success: true,
      message: "Legacy cron reminder scan is disabled. QStash per-task scheduling is active.",
    });
  } catch (error) {
    console.error("Error running task reminder job:", error);
    return res.status(500).json({
      success: false,
      error: "Task reminders failed",
      message: process.env.NODE_ENV === "production" ? undefined : error.message,
    });
  }
}

module.exports = handler;
