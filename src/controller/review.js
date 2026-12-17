import mongoose from "mongoose";

import {
    createReviewService,
    getUserReviewsService,
    getPendingReviewsService,
    updateReviewService,
    deleteReviewService,
} from "../service/review.js";

const getAuthenticatedUserId = (req) =>
    req.user?.userId || req.user?.id || req.user?._id;

const sendError = (res, error) => {
    const status = error.statusCode || 500;

    if (status === 500) {
        console.error("REVIEW ERROR:", error);
    }

    return res.status(status).json({
        success: false,
        message:
            status === 500
                ? "Unable to process review request"
                : error.message,
    });
};

// ======================================================
// CREATE REVIEW
// ======================================================

export const createReview = async (req, res) => {
    try {
        const reviewerId = getAuthenticatedUserId(req);

        if (!reviewerId) {
            return res.status(401).json({
                success: false,
                message: "Unauthorized",
            });
        }

        const {
            rideId,
            revieweeId,
            rating,
            tags,
            comment,
        } = req.body;

        if (
            !mongoose.isValidObjectId(rideId) ||
            !mongoose.isValidObjectId(revieweeId)
        ) {
            return res.status(400).json({
                success: false,
                message: "Invalid ride or user ID",
            });
        }

        const { review } = await createReviewService({
            rideId,
            reviewerId,
            revieweeId,
            rating,
            tags,
            comment,
        });

        return res.status(201).json({
            success: true,
            message: "Rating submitted successfully",
            data: review,
        });
    } catch (error) {
        return sendError(res, error);
    }
};

// ======================================================
// GET PENDING REVIEWS
// ======================================================

export const getPendingReviews = async (req, res) => {
    try {
        const userId = getAuthenticatedUserId(req);

        if (!userId) {
            return res.status(401).json({
                success: false,
                message: "Unauthorized",
            });
        }

        const pending =
            await getPendingReviewsService(userId);

        return res.status(200).json({
            success: true,
            data: pending,
        });
    } catch (error) {
        return sendError(res, error);
    }
};

// ======================================================
// GET USER REVIEWS
// ======================================================

export const getUserReviews = async (req, res) => {
    try {
        const { userId } = req.params;

        if (!mongoose.isValidObjectId(userId)) {
            return res.status(400).json({
                success: false,
                message: "Invalid user ID",
            });
        }

        const reviews =
            await getUserReviewsService(userId);

        return res.status(200).json({
            success: true,
            data: reviews,
        });
    } catch (error) {
        return sendError(res, error);
    }
};

// ======================================================
// UPDATE REVIEW
// ======================================================

export const updateReview = async (req, res) => {
    try {
        const reviewerId = getAuthenticatedUserId(req);

        if (!reviewerId) {
            return res.status(401).json({
                success: false,
                message: "Unauthorized",
            });
        }

        if (!mongoose.isValidObjectId(req.params.id)) {
            return res.status(400).json({
                success: false,
                message: "Invalid review ID",
            });
        }

        const review = await updateReviewService({
            reviewId: req.params.id,
            reviewerId,
            rating: req.body.rating,
            tags: req.body.tags,
            comment: req.body.comment,
        });

        return res.status(200).json({
            success: true,
            message: "Review updated successfully",
            data: review,
        });
    } catch (error) {
        return sendError(res, error);
    }
};

// ======================================================
// DELETE REVIEW
// ======================================================

export const deleteReview = async (req, res) => {
    try {
        const reviewerId = getAuthenticatedUserId(req);

        if (!reviewerId) {
            return res.status(401).json({
                success: false,
                message: "Unauthorized",
            });
        }

        if (!mongoose.isValidObjectId(req.params.id)) {
            return res.status(400).json({
                success: false,
                message: "Invalid review ID",
            });
        }

        await deleteReviewService({
            reviewId: req.params.id,
            reviewerId,
        });

        return res.status(200).json({
            success: true,
            message: "Review deleted successfully",
        });
    } catch (error) {
        return sendError(res, error);
    }
};