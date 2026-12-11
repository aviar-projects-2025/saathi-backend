import express from "express";

import {
  requestRide,
  getBookride,
  editBookride,
  deleteBookride,
  statusBookride,
  getBookrideSend,
} from "../controller/bookride.js";

// Replace this import with your existing authentication middleware.
import {verifyToken} from "../middleware/auth.js";

const router = express.Router();

router.get("/:userId", getBookride);

router.get("/send/:userId", getBookrideSend);

router.post("/:rideId", verifyToken, requestRide);

router.put("/edit/:id", editBookride);

router.patch("/:requestId/status", statusBookride);

router.delete("/:requestId", deleteBookride);

export default router;