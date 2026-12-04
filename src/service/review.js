
// src/service/review.js

import Review from "../model/review.js";
import Ride from "../model/ride.js";
import User from "../model/user.js";
import mongoose from "mongoose";
import { getProfileImageSignedUrl } from "../controller/s3Controller.js";

/**
 * Apply rating aggregate to the reviewee.
 *
 * delta: +1 for a new review.
 * rating: rating being added.
 * recompute: true for edit/delete operations.
 */
const applyRatingAggregate = async (
    userId,
    { delta = 0, rating = 0, recompute = false } = {}
) => {
    if (!userId) return;

    // ---------- RECOMPUTE PATH (edit / delete) ----------
    if (recompute) {
        const [agg] = await Review.aggregate([
            {
                $match: {
                    revieweeId: new mongoose.Types.ObjectId(String(userId)),
                },
            },
            {
                $group: {
                    _id: "$revieweeId",
                    count: { $sum: 1 },
                    sum: { $sum: "$rating" },
                    avg: { $avg: "$rating" },
                },
            },
        ]);

        const count = agg?.count ?? 0;
        const sum = agg?.sum ?? 0;
        const avg = agg?.avg ?? 0;

        await User.updateOne(
            { _id: userId },
            {
                $set: {
                    ratingCount: count,
                    ratingSum: sum,
                    ratingAvg: Number(avg.toFixed(2)),
                },
            }
        );

        return;
    }

    // ---------- INCREMENT PATH (new review) ----------
    const r = Number(rating);

    if (!Number.isFinite(r)) return;

    const inc = Number(delta) || 0;

    if (!inc) return;

    await User.updateOne(
        { _id: userId },
        [
            {
                $set: {
                    ratingCount: {
                        $add: [
                            { $ifNull: ["$ratingCount", 0] },
                            inc,
                        ],
                    },
                    ratingSum: {
                        $add: [
                            { $ifNull: ["$ratingSum", 0] },
                            inc > 0 ? r : 0,
                        ],
                    },
                },
            },
            {
                $set: {
                    ratingAvg: {
                        $cond: [
                            { $gt: ["$ratingCount", 0] },
                            {
                                $round: [
                                    {
                                        $divide: [
                                            "$ratingSum",
                                            "$ratingCount",
                                        ],
                                    },
                                    2,
                                ],
                            },
                            0,
                        ],
                    },
                },
            },
        ],
        { updatePipeline: true }
    );
};


// ======================================================
// CREATE USER REVIEW
// ======================================================

export const createReviewService = async (data) => {
    const {
        rideId,
        reviewerId,
        revieweeId,
        rating,
        tags,
        comment,
    } = data;

    const ride = await Ride.findById(rideId);

    if (!ride) {
        throw new Error("Ride not found");
    }

    if (ride.travelStatus !== "Completed") {
        throw new Error("You can only review a completed ride");
    }

    if (String(reviewerId) === String(revieweeId)) {
        throw new Error("You cannot review yourself");
    }

    const existing = await Review.findOne({
        rideId,
        reviewerId,
        revieweeId,
    });

    if (existing) {
        throw new Error("You have already reviewed this user for this ride");
    }

    let review;

    try {
        review = await Review.create({
            rideId,
            reviewerId,
            revieweeId,
            rating,
            tags,
            comment,
            autoRated: false,
            ratedBy: "user",
        });
    } catch (err) {
        if (err?.code === 11000) {
            throw new Error("You have already reviewed this user for this ride");
        }

        throw err;
    }

    await applyRatingAggregate(revieweeId, {
        delta: 1,
        rating,
    });

    return {
        review,
        created: true,
    };
};


// ======================================================
// CREATE SYSTEM REVIEW
// ======================================================

export const createSystemReviewService = async ({
    rideId,
    reviewerId,
    revieweeId,
    rating = 5,
}) => {
    const existing = await Review.findOne({
        rideId,
        reviewerId,
        revieweeId,
    }).lean();

    if (existing) {
        return {
            review: existing,
            created: false,
        };
    }

    let review;

    try {
        review = await Review.create({
            rideId,
            reviewerId,
            revieweeId,
            rating,
            tags: [],
            comment: "",
            autoRated: true,
            ratedBy: "system",
        });
    } catch (err) {
        if (err?.code === 11000) {
            const dup = await Review.findOne({
                rideId,
                reviewerId,
                revieweeId,
            }).lean();

            return {
                review: dup,
                created: false,
            };
        }

        throw err;
    }

    await applyRatingAggregate(revieweeId, {
        delta: 1,
        rating,
    });

    return {
        review,
        created: true,
    };
};


// ======================================================
// UPDATE REVIEW
// ======================================================

export const updateReviewService = async ({
    reviewId,
    reviewerId,
    rating,
    tags,
    comment,
}) => {
    const review = await Review.findOneAndUpdate(
        {
            _id: reviewId,
            reviewerId,
        },
        {
            $set: {
                rating,
                tags,
                comment,
            },
        },
        {
            new: true,
        }
    );

    if (!review) {
        throw new Error("Review not found");
    }

    await applyRatingAggregate(review.revieweeId, {
        recompute: true,
    });

    return review;
};


// ======================================================
// DELETE REVIEW
// ======================================================

export const deleteReviewService = async ({
    reviewId,
    reviewerId,
}) => {
    const review = await Review.findOneAndDelete({
        _id: reviewId,
        reviewerId,
    });

    if (!review) {
        throw new Error("Review not found");
    }

    await applyRatingAggregate(review.revieweeId, {
        recompute: true,
    });

    return review;
};


// ======================================================
// PROFILE IMAGE SIGNED URL HELPER
// Same implementation as ride.js
// ======================================================

const addProfileImageUrl = async (user) => {
    if (!user || typeof user !== "object") {
        return user;
    }

    const userData =
        typeof user.toObject === "function"
            ? user.toObject()
            : { ...user };

    if (!userData.profileImage) {
        return {
            ...userData,
            profileImageUrl: null,
        };
    }

    try {
        return {
            ...userData,
            profileImageUrl: await getProfileImageSignedUrl(
                userData.profileImage
            ),
        };
    } catch (error) {
        console.error(
            "Failed to sign profile image URL:",
            error.message
        );

        return {
            ...userData,
            profileImageUrl: null,
        };
    }
};


// ======================================================
// GET USER REVIEWS WITH PROFILE IMAGE URL
// ======================================================

export const getUserReviewsService = async (userId) => {
    const reviews = await Review.find({
        revieweeId: userId,
    })
        .populate(
            "reviewerId",
            "firstName lastName profileImage"
        )
        .sort({
            createdAt: -1,
        })
        .lean();

    return await Promise.all(
        reviews.map(async (review) => ({
            ...review,
            reviewerId: await addProfileImageUrl(
                review.reviewerId
            ),
        }))
    );
};
