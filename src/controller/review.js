
// src/controller/review.js

import BookRide from "../model/bookride.js";
import {
    createReviewService,
    getUserReviewsService,
    updateReviewService,
    deleteReviewService,
} from "../service/review.js";

export const createReview = async (req, res) => {
    try {
        const reviewerId = req.user?.userId || req.user?.id;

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

        if (!rideId || !revieweeId || !rating) {
            return res.status(400).json({
                success: false,
                message: "Missing required fields",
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

        await BookRide.findOneAndUpdate(
            {
                rideId,
                requestedBy: reviewerId,
            },
            {
                hasRated: true,
            }
        );

        // Fetch the updated review list with signed profile image URLs
        const reviews = await getUserReviewsService(revieweeId);

        const createdReview = reviews.find(
            (item) => String(item._id) === String(review._id)
        );

        return res.status(201).json({
            success: true,
            message: "Rating submitted successfully",
            data: createdReview || review,
        });

    } catch (error) {
        return res.status(400).json({
            success: false,
            message: error.message,
        });
    }
};


// GET USER REVIEWS
export const getUserReviews = async (req, res) => {
    try {
        const { userId } = req.params;

        const reviews = await getUserReviewsService(userId);

        return res.status(200).json({
            success: true,
            data: reviews,
        });

    } catch (error) {
        console.error("GET USER REVIEWS ERROR:", error);

        return res.status(500).json({
            success: false,
            message: error.message,
        });
    }
};


// UPDATE REVIEW
export const updateReview = async (req, res) => {
    try {
        const reviewerId = req.user?.userId || req.user?.id;

        if (!reviewerId) {
            return res.status(401).json({
                success: false,
                message: "Unauthorized",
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
            data: review,
        });

    } catch (error) {
        return res.status(400).json({
            success: false,
            message: error.message,
        });
    }
};


// DELETE REVIEW
export const deleteReview = async (req, res) => {
    try {
        const reviewerId = req.user?.userId || req.user?.id;

        if (!reviewerId) {
            return res.status(401).json({
                success: false,
                message: "Unauthorized",
            });
        }

        await deleteReviewService({
            reviewId: req.params.id,
            reviewerId,
        });

        return res.status(200).json({
            success: true,
            message: "Review deleted",
        });

    } catch (error) {
        return res.status(400).json({
            success: false,
            message: error.message,
        });
    }
};
