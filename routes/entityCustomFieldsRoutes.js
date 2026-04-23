const express = require("express");

/**
 * Single entry point to merge custom_fields JSONB for CRM entities.
 * PATCH /:entityType/:id/custom-fields
 */
function createEntityCustomFieldsRouter(controller, authMiddleware) {
  const router = express.Router();
  const { verifyToken } = authMiddleware;

  router.use(verifyToken);
  router.patch(
    "/:entityType/:id/custom-fields",
    controller.patchCustomFields
  );

  return router;
}

module.exports = createEntityCustomFieldsRouter;
