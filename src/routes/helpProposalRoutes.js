import express from "express";
import {
  createHelpProposal,
  getReceivedHelpProposals,
  getSentHelpProposals,
  respondToHelpProposal,
  updateHelpRideStatus,
  unmatchHelpProposal,
  cancelMatchedHelpRide,
} from "../controller/helpProposalController.js";
import { verifyToken } from "../middleware/auth.js";

const router = express.Router();
router.post("/", verifyToken, createHelpProposal);
router.get("/received", verifyToken, getReceivedHelpProposals);
router.get("/sent", verifyToken, getSentHelpProposals);
router.patch("/:id/respond", verifyToken, respondToHelpProposal);
router.patch("/:id/unmatch", verifyToken, unmatchHelpProposal);
router.patch("/:id/cancel", verifyToken, cancelMatchedHelpRide);
router.patch("/ride/:rideId/status", verifyToken, updateHelpRideStatus);

export default router;