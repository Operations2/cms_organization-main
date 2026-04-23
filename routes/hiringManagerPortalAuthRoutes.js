const express = require("express");
const HiringManagerPortalAuthController = require("../controllers/hiringManagerPortalAuthController");

module.exports = function hiringManagerPortalAuthRoutes(pool) {
  const router = express.Router();
  const controller = new HiringManagerPortalAuthController(pool);

  router.post("/login", controller.login.bind(controller));
  router.get("/me", controller.portalAuth.bind(controller), controller.me.bind(controller));
  router.get("/profile", controller.portalAuth.bind(controller), controller.profile.bind(controller));
  router.post("/logout", controller.portalAuth.bind(controller), controller.logout.bind(controller));
  router.post(
    "/change-password",
    controller.portalAuth.bind(controller),
    controller.changePassword.bind(controller)
  );

  return router;
};
