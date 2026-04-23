const express = require("express");
const HiringManagerPortalAuthController = require("../controllers/hiringManagerPortalAuthController");
const hiringManagerPortalTimecardsController = require("../controllers/hiringManagerPortalTimecardsController");

module.exports = function hiringManagerPortalTimecardsRoutes(pool) {
  const router = express.Router();
  const authController = new HiringManagerPortalAuthController(pool);
  const ctrl = hiringManagerPortalTimecardsController(pool);
  const auth = authController.portalAuth.bind(authController);

  router.get("/home", auth, ctrl.home.bind(ctrl));
  router.get("/timecards", auth, ctrl.list.bind(ctrl));
  router.post("/timecards/:id/review", auth, ctrl.review.bind(ctrl));
  router.get("/invoices", auth, ctrl.invoices.bind(ctrl));

  return router;
};
