// routes/jobXMLRoutes.js
const express = require("express");

function createJobXMLRouter(jobXMLController) {
    const router = express.Router();

    router.get("/", jobXMLController.getXMLFeed);
    router.get("/import/trigger", jobXMLController.importTrigger);

    return router;
}

module.exports = createJobXMLRouter;