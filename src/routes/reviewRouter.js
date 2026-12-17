import express from "express";

import {
    createReview,
    getUserReviews,
    getPendingReviews,
} from "../controller/review.js";

import { verifyToken } from "../middleware/auth.js";

const router = express.Router();

router.use(verifyToken);

// Get pending ratings for the logged-in user.
router.get("/pending", getPendingReviews);

// Get reviews received by a user.
router.get("/user/:userId", getUserReviews);

// Submit a rating.
router.post("/", createReview);

export default router;