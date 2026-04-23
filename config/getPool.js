// Lazy-initialized pool for serverless and long-running server use.
const { createPool } = require("./database");

const GLOBAL_POOL_KEY = "__cmsOrganizationPgPool__";
const GLOBAL_CLOSE_HANDLER_KEY = "__cmsOrganizationPoolCloseRegistered__";

function getPool() {
  if (!global[GLOBAL_POOL_KEY]) {
    global[GLOBAL_POOL_KEY] = createPool();
  }
  return global[GLOBAL_POOL_KEY];
}

async function closePool() {
  const pool = global[GLOBAL_POOL_KEY];
  if (!pool) return;
  try {
    await pool.end();
  } catch (error) {
    console.error("Error while closing PostgreSQL pool:", error.message);
  } finally {
    global[GLOBAL_POOL_KEY] = null;
  }
}

function registerPoolCloseHandlers() {
  if (global[GLOBAL_CLOSE_HANDLER_KEY]) return;
  global[GLOBAL_CLOSE_HANDLER_KEY] = true;

  const shutdown = async (signal, exitCode = 0) => {
    await closePool();
    if (signal === "SIGUSR2") {
      // Nodemon uses SIGUSR2 for restarts.
      process.kill(process.pid, "SIGUSR2");
      return;
    }
    process.exit(exitCode);
  };

  process.once("SIGINT", () => shutdown("SIGINT", 0));
  process.once("SIGTERM", () => shutdown("SIGTERM", 0));
  process.once("SIGUSR2", () => shutdown("SIGUSR2", 0));
}

module.exports = { getPool, closePool, registerPoolCloseHandlers };